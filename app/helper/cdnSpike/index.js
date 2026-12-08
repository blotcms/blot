// A prototype of a CDN in front of one site's pages (#3259). It is fenced to
// the blog named by BLOT_CDN_SPIKE_BLOG_ID and switched on from that site's
// Flags page; for every other blog each function here returns at once.
//
// The CDN zone (BLOT_CDN_SPIKE_ZONE_ID) fetches pages from an origin-only host,
// cdnorigin-<handle>.<host>, which renders the site as if it lived on
// BLOT_CDN_SPIKE_HOST. When the site changes, a run keeps the zone's bypass
// rule (BLOT_CDN_SPIKE_BYPASS_RULE, cache time 0) on while the change lands,
// purges the whole zone once the rule has spread, and switches the rule off
// once nothing has changed for a moment. A location the rule or the purge
// hasn't reached keeps serving the old page until it does, so no reader sees
// an old page after a new one.
//
// Syncs hold the run open from the moment they take the folder lock until
// they release it (hold, release). Everything else that changes the site
// passes through Blog.flushCache, which extends or starts a run (pulse).
const config = require("config");
const client = require("models/client");
const api = require("./api");

const BLOG_ID = process.env.BLOT_CDN_SPIKE_BLOG_ID || "";
const HOST = process.env.BLOT_CDN_SPIKE_HOST || "";
const ZONE_ID = process.env.BLOT_CDN_SPIKE_ZONE_ID || "";
const BYPASS_RULE = process.env.BLOT_CDN_SPIKE_BYPASS_RULE || "";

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
// Before a new run when switching the rule on failed
const RETRY_MS = 10 * 1000;
const RETRIES = 5;
const HISTORY = 20;

const keys = {
  enabled: (blogID) => `blog:${blogID}:cdnSpike:enabled`,
  run: (blogID) => `blog:${blogID}:cdnSpike:run`,
  holders: (blogID) => `blog:${blogID}:cdnSpike:holders`,
  activity: (blogID) => `blog:${blogID}:cdnSpike:activity`,
  history: (blogID) => `blog:${blogID}:cdnSpike:history`,
};

function fenced(blogID) {
  return (
    !!BLOG_ID &&
    !!HOST &&
    !!ZONE_ID &&
    !!BYPASS_RULE &&
    !!config.bunny.secret &&
    blogID === BLOG_ID
  );
}

function originHost(handle) {
  return "cdnorigin-" + handle + "." + config.host;
}

// Whether a request on this host is the CDN fetching the fenced blog
function isOriginHost(host, blog) {
  return (
    !!blog &&
    fenced(blog.id) &&
    typeof host === "string" &&
    host.toLowerCase() === originHost(blog.handle)
  );
}

async function isEnabled(blogID) {
  if (!fenced(blogID)) return false;
  return (await client.get(keys.enabled(blogID))) === "1";
}

// Switching off leaves the bypass rule on for good, so readers who still
// reach the zone get every page from the origin and never a stale one.
// Switching on starts a run, which purges what the zone held and then lets
// it cache again.
async function setEnabled(blogID, enabled) {
  if (!fenced(blogID)) return;
  if (enabled) {
    await client.set(keys.enabled(blogID), "1");
    await touch(blogID, "switched on");
  } else {
    await client.del(keys.enabled(blogID));
    await api.setRule(ZONE_ID, BYPASS_RULE, true);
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
    if (!fenced(blogID)) return;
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

// Runs in the background in the process that started the run. Never rejects.
async function drive(blogID, runID, reason, attempt) {
  const t = { reason, opened: Date.now() };
  let next = null;

  try {
    await api.setRule(ZONE_ID, BYPASS_RULE, true);
    t.ruleOn = Date.now();

    for (;;) {
      await wait(TICK_MS);
      const now = Date.now();

      const kept = await client.set(keys.run(blogID), runID, {
        XX: true,
        EX: RUN_TTL_S,
      });
      if (!kept) throw new Error("lost the run key");

      if (!t.purged && now >= t.ruleOn + SPREAD_MS) {
        await api.purge(ZONE_ID);
        t.purged = Date.now();
        continue;
      }

      if (!t.long && now - t.opened > LONG_RUN_MS) {
        t.long = true;
        console.log("[cdn-spike] run longer than 5 minutes", blogID);
      }

      if (!t.purged || now < t.purged + SETTLE_MS) continue;
      if (await active(blogID, now)) continue;
      if (now - (await lastActivity(blogID)) < QUIET_MS) continue;
      break;
    }

    t.decided = Date.now();
    // Switched off meanwhile: the rule stays on (see setEnabled)
    if (await isEnabled(blogID)) {
      await setRuleOff();
      t.ruleOff = Date.now();
    }

    // A change that landed while the rule was going off needs a run of its
    // own, since locations may cache it once the rule has gone
    if ((await lastActivity(blogID)) > t.decided) next = "late change";
  } catch (err) {
    t.error = err.message;
    console.error("[cdn-spike] run failed", blogID, err.message);
    // The rule never went on, so nothing was invalidated: try again shortly
    if (!t.ruleOn && attempt < RETRIES) {
      await wait(RETRY_MS);
      next = "retry";
    }
  }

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

async function setRuleOff() {
  let error;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await api.setRule(ZONE_ID, BYPASS_RULE, false);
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
    error: t.error || null,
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

// What the Flags page shows for the fenced blog, or null for any other
async function status(blogID) {
  if (!fenced(blogID)) return null;
  const [enabled, running, history] = await Promise.all([
    client.get(keys.enabled(blogID)),
    client.get(keys.run(blogID)),
    client.lRange(keys.history(blogID), 0, HISTORY - 1),
  ]);
  return {
    enabled: enabled === "1",
    running: !!running,
    publicHost: HOST,
    history: history.map((entry) => JSON.parse(entry)),
  };
}

module.exports = {
  fenced,
  originHost,
  isOriginHost,
  publicHost: () => HOST,
  isEnabled,
  setEnabled,
  hold,
  release,
  pulse,
  status,
};
