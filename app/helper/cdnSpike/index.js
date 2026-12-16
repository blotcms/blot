// A prototype of a CDN in front of a site's pages (#3259). It serves only
// sites with CDN settings (site.js: the zone, the host readers use and the
// storage zone), which setup.js writes, and is switched on from the site's
// Flags page; for every other blog each function here returns at once.
//
// The site's CDN zone fetches pages from an origin-only host,
// cdnorigin-<handle>.<host>, which renders the site as if it lived on the
// host readers use. When the site changes, a run switches the zone's
// bypass rule (cache time 0; the zone's rules are in rules.js) on, so the
// change is live in seconds. Once nothing has changed for a moment and the
// rule has spread, it purges the whole zone, which also starts the zone's
// storage cache afresh, and puts the site's pages into that new storage
// cache (stage.js). Once the purge has settled it switches the bypass off,
// fetches the busiest pages and the files they use at every location
// (warm.js), and deletes the storage cache's old folders. A location the rule
// or the purge hasn't reached keeps serving the old page until it does, so
// no reader sees an old page after a new one. Pages link to versioned files
// on the site's own host under /_cdn/, so a page needs one connection, not
// two; the zone fetches those from the CDN host (rules.js).
//
// Syncs hold the run open from the moment they take the folder lock until
// they release it (hold, release). Everything else that changes the site
// passes through Blog.flushCache, which extends or starts a run (pulse).
const config = require("../../config");
const client = require("../../models/client");
const api = require("./api");
const { stage, prune, PREFIX } = require("./stage");
const { warm } = require("./warm");
const rules = require("./rules");
const site = require("./site");

// After the rule goes on, before the purge: the rule reaches almost every
// location within 4-8 s
const SPREAD_MS = 15 * 1000;
// After the purge, before the rule may go off
const SETTLE_MS = 15 * 1000;
// How long nothing must change before the rule goes off
const QUIET_MS = 3 * 1000;
// A sync that never releases its hold stops holding the run after this
const HOLD_MS = 10 * 60 * 1000;
// A run longer than this is logged: readers are on the origin meanwhile
const LONG_RUN_MS = 5 * 60 * 1000;
// The run's key expires this long after its process stops ticking (a
// deploy), so the next change starts a new run. The rule stays on till then,
// which only makes pages slower.
const RUN_TTL_S = 30;
const TICK_MS = 1000;
const HEARTBEAT_MS = 5 * 1000;
// Before a new run when switching the rule on failed
const RETRY_MS = 10 * 1000;
const RETRIES = 5;
const HISTORY = 20;
// How long the purge may take to give the zone a new cache version
const VERSION_WAIT_MS = 10 * 1000;
// After the rules change, before warming
const RULES_SPREAD_MS = 8 * 1000;

const keys = {
  enabled: (blogID) => `blog:${blogID}:cdnSpike:enabled`,
  run: (blogID) => `blog:${blogID}:cdnSpike:run`,
  holders: (blogID) => `blog:${blogID}:cdnSpike:holders`,
  activity: (blogID) => `blog:${blogID}:cdnSpike:activity`,
  history: (blogID) => `blog:${blogID}:cdnSpike:history`,
};

function originHost(handle) {
  return "cdnorigin-" + handle + "." + config.host;
}

// The site's CDN settings when a request on this host is its zone fetching
// a page, otherwise null. Other hosts cost no lookup.
async function originSite(host, blog) {
  if (!blog || typeof host !== "string") return null;
  if (host.toLowerCase() !== originHost(blog.handle)) return null;
  return site.get(blog.id);
}

const LINK_TAG = /<link\b[^>]*>\s*/gi;
const HINT = /\brel=["']?(preconnect|dns-prefetch)\b/i;
const HREF = /\bhref=["']?([^"'\s>]+)/i;

// Whether a tag's href is the CDN host itself, with or without a scheme
function isCdnHref(tag) {
  const href = (tag.match(HREF) || [])[1] || "";
  const cdnHost = config.cdn.origin.replace(/^https?:/, "");
  return href.replace(/^https?:/, "").replace(/\/$/, "") === cdnHost;
}

// Pages link to the CDN's versioned files on the site's own host instead,
// where the zone fetches them from the CDN host. A preconnect or dns-prefetch
// hint for the CDN host goes, since it would open a connection nothing uses.
function sameHostAssets(html) {
  const cdnHost = config.cdn.origin.replace(/^https?:/, "");
  return html
    .replace(LINK_TAG, (tag) => (HINT.test(tag) && isCdnHref(tag) ? "" : tag))
    .split(config.cdn.origin + "/")
    .join(PREFIX)
    .split(cdnHost + "/")
    .join(PREFIX);
}

async function isEnabled(blogID) {
  if (!(await site.get(blogID))) return false;
  return (await client.get(keys.enabled(blogID))) === "1";
}

// Switching off leaves the bypass rule on for good, so readers who still
// reach the zone get every page from the origin and never a stale one.
// Switching on starts a run, which purges what the zone held and then lets
// it cache again.
async function setEnabled(blogID, enabled) {
  const settings = await site.get(blogID);
  if (!settings) return;
  if (enabled) {
    await client.set(keys.enabled(blogID), "1");
    await touch(blogID, "switched on");
  } else {
    await client.del(keys.enabled(blogID));
    const rule = await rules.ensure(settings.zoneID);
    await api.setRule(settings.zoneID, rule.bypass, true);
  }
}

// A sync took the folder lock: its changes can go live from now on
async function hold(blogID, id) {
  try {
    if (!(await isEnabled(blogID))) return;
    await client.zAdd(keys.holders(blogID), {
      score: Date.now() + HOLD_MS,
      value: String(id),
    });
    await touch(blogID, "sync");
  } catch (err) {
    console.error("[cdn-spike] hold", blogID, err.message);
  }
}

// The sync released the lock
async function release(blogID, id) {
  try {
    if (!(await site.get(blogID))) return;
    const removed = await client.zRem(keys.holders(blogID), String(id));
    if (removed) await client.set(keys.activity(blogID), String(Date.now()));
  } catch (err) {
    console.error("[cdn-spike] release", blogID, err.message);
  }
}

// The site changed outside a sync, or a sync's change landed
async function pulse(blogID, reason) {
  try {
    if (!(await isEnabled(blogID))) return;
    await touch(blogID, reason);
  } catch (err) {
    console.error("[cdn-spike] pulse", blogID, err.message);
  }
}

async function touch(blogID, reason, attempt = 0) {
  await client.set(keys.activity(blogID), String(Date.now()));
  const runID = Date.now().toString(36) + Math.random().toString(36).slice(2);
  const won = await client.set(keys.run(blogID), runID, {
    NX: true,
    EX: RUN_TTL_S,
  });
  if (won) drive(blogID, runID, reason, attempt);
}

async function active(blogID, now) {
  await client.zRemRangeByScore(keys.holders(blogID), 0, now);
  return client.zCard(keys.holders(blogID));
}

async function lastActivity(blogID) {
  return parseInt((await client.get(keys.activity(blogID))) || "0", 10);
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One second of a run: renews its key, and notes a run that goes on too long
async function tick(blogID, runID, t) {
  await wait(TICK_MS);
  const kept = await client.set(keys.run(blogID), runID, {
    XX: true,
    EX: RUN_TTL_S,
  });
  if (!kept) throw new Error("lost the run key");
  if (!t.long && Date.now() - t.opened > LONG_RUN_MS) {
    t.long = true;
    console.log("[cdn-spike] run longer than 5 minutes", blogID);
  }
}

async function until(blogID, runID, t, time) {
  while (Date.now() < time) await tick(blogID, runID, t);
}

// Runs in the background in the process that started the run. Never rejects.
async function drive(blogID, runID, reason, attempt) {
  const t = { reason, opened: Date.now() };
  let next = null;

  // Staging and warming outlast the run key's expiry,
  // so keep it alive until the run ends: a second run must not start
  // meanwhile and switch the rules under this one
  const heartbeat = setInterval(() => {
    client
      .set(keys.run(blogID), runID, { XX: true, EX: RUN_TTL_S })
      .catch(() => {});
  }, HEARTBEAT_MS);

  try {
    const settings = await site.get(blogID);
    // Taken down meanwhile (setup.js): nothing to switch, nothing to retry
    if (!settings) {
      t.error = "no CDN settings";
      attempt = RETRIES;
      throw new Error(t.error);
    }
    const { zoneID, host, storage } = settings;
    const rule = await rules.ensure(zoneID);
    await api.setRule(zoneID, rule.bypass, true);
    t.ruleOn = Date.now();

    // Wait for the site to go quiet
    for (;;) {
      await tick(blogID, runID, t);
      const now = Date.now();
      if (await active(blogID, now)) continue;
      if (now - (await lastActivity(blogID)) < QUIET_MS) continue;
      break;
    }

    t.decided = Date.now();

    // A password-protected site must never be cached: the zone would serve
    // its pages to every reader. Its readers reach the proxy instead
    // (lifecycle.js), but some still reach the zone until the DNS change
    // spreads, so its runs purge whatever the zone held from before the
    // password and leave the bypass on, so those requests reach our
    // password check too.
    const blog = await getBlog(blogID);
    const locked = !!blog.accessVersion;

    // Only a full purge, made once the bypass has reached every location so
    // nothing refills an old copy meanwhile, is safe (#3259): purges by URL
    // left some locations stale for good in the spike
    const before = (await api.zone(zoneID)).CacheVersion;
    await until(blogID, runID, t, t.ruleOn + SPREAD_MS);
    await api.purge(zoneID);
    t.purged = Date.now();

    // Staging overlaps the purge settling. A failed upload only means
    // pages come from us until the storage cache has fetched them itself.
    let staged = null;
    let zone = null;
    if (!locked) {
      try {
        zone = await newVersion(zoneID, before, storage);
        staged = await stage(originHost(blog.handle), host, zone);
        t.staged = Date.now();
        t.stage = staged;
      } catch (err) {
        t.stageError = err.message;
        console.error("[cdn-spike] stage failed", blogID, err.message);
      }
    }

    await until(blogID, runID, t, t.purged + SETTLE_MS);

    // A change that landed while staging isn't in the storage cache: leave
    // the bypass on for the next run rather than serve what was staged
    const changed = (await lastActivity(blogID)) > t.decided;

    // Switched off meanwhile: the rule stays on (see setEnabled). A password
    // set while the run went on keeps it on too.
    if (changed) {
      next = "late change";
    } else if (locked || (await getBlog(blogID)).accessVersion) {
      t.error = "password protected: the bypass stays on";
    } else if (await isEnabled(blogID)) {
      await retry(() => api.setRule(zoneID, rule.bypass, false));
      t.ruleOff = Date.now();

      if (staged && staged.warm.length) {
        await wait(RULES_SPREAD_MS);
        try {
          t.warm = await warm(host, staged.warm, staged.homeHash);
          t.warmed = Date.now();
        } catch (err) {
          t.warmError = err.message;
        }
      }

      // Nothing reads the old folders once the bypass is off
      if (zone) {
        try {
          t.pruned = await prune(zone);
        } catch (err) {
          console.error("[cdn-spike] prune", blogID, err.message);
        }
      }
    }

    // A change that landed while the rules were changing needs a run of its
    // own, since locations may cache it once the bypass has gone
    if (!next && (await lastActivity(blogID)) > t.decided) next = "late change";
  } catch (err) {
    t.error = err.message;
    console.error("[cdn-spike] run failed", blogID, err.message);
    // The rule never went on, so nothing was invalidated: try again shortly
    if (!t.ruleOn && attempt < RETRIES) {
      await wait(RETRY_MS);
      next = "retry";
    }
  }

  clearInterval(heartbeat);
  await record(blogID, t);

  try {
    // Only delete the key while it is still this run's
    if ((await client.get(keys.run(blogID))) === runID)
      await client.del(keys.run(blogID));
    if (next) await touch(blogID, next, next === "retry" ? attempt + 1 : 0);
  } catch (err) {
    console.error("[cdn-spike] run end", blogID, err.message);
  }
}

// The zone's name and cache version once a purge has changed the version
// from before's, with the storage zone behind its storage cache
async function newVersion(zoneID, before, storage) {
  const started = Date.now();
  for (;;) {
    const zone = await api.zone(zoneID);
    if (zone.CacheVersion !== before)
      return { name: zone.Name, version: zone.CacheVersion, storage };
    if (Date.now() - started > VERSION_WAIT_MS)
      throw new Error("the purge didn't change the cache version");
    await wait(500);
  }
}

// Required here: models/blog requires this module (flushCache)
async function getBlog(blogID) {
  const blog = await require("../../models/blog/get")({ id: blogID });
  if (!blog) throw new Error("no blog");
  return blog;
}

async function retry(fn) {
  let error;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fn();
    } catch (err) {
      error = err;
      await wait(2000);
    }
  }
  throw error;
}

async function record(blogID, t) {
  const since = (time) =>
    typeof time === "number" ? +((time - t.opened) / 1000).toFixed(1) : null;

  const entry = {
    reason: t.reason,
    opened: new Date(t.opened).toISOString(),
    ruleOn: since(t.ruleOn),
    purged: since(t.purged),
    ruleOff: since(t.ruleOff),
    staged: since(t.staged),
    warmed: since(t.warmed),
    stage: t.stage
      ? {
          pages: t.stage.pages,
          uploaded: t.stage.uploaded,
          seconds: t.stage.seconds,
        }
      : null,
    pruned: t.pruned ?? null,
    warm: t.warm || null,
    error: t.error || t.stageError || t.warmError || null,
  };

  console.log("[cdn-spike] run", blogID, JSON.stringify(entry));

  try {
    await client
      .multi()
      .lPush(keys.history(blogID), JSON.stringify(entry))
      .lTrim(keys.history(blogID), 0, HISTORY - 1)
      .exec();
  } catch (err) {
    console.error("[cdn-spike] record", blogID, err.message);
  }
}

// What the Flags page shows for a site the CDN serves, or null for any other
async function status(blogID) {
  const settings = await site.get(blogID);
  if (!settings) return null;
  const [enabled, running, history] = await Promise.all([
    client.get(keys.enabled(blogID)),
    client.get(keys.run(blogID)),
    client.lRange(keys.history(blogID), 0, HISTORY - 1),
  ]);
  return {
    enabled: enabled === "1",
    running: !!running,
    publicHost: settings.host,
    history: history.map((entry) => JSON.parse(entry)),
  };
}

module.exports = {
  sameHostAssets,
  site: site.get,
  originHost,
  originSite,
  isEnabled,
  setEnabled,
  hold,
  release,
  pulse,
  status,
};
