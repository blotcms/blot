// Keeps a site's CDN resources (#3259) in step with the site. Blog.flushCache
// calls check() after every change to a site with CDN settings, or with a
// teardown left to finish:
//
// - A site that is disabled, unpaid or deleted, or whose domain changed away
//   from the hostname its zone serves, has its zone taken down (setup.js
//   teardown). Its record under host.<host> then points at the proxy, as a
//   site off the CDN. Setting it up again is the setup script's job.
// - A new handle moves the zone's origin to the new origin-only host.
// - A password-protected site skips the zone entirely: its record points at
//   the proxy, which checks the password (the zone strips cookies, so no one
//   could sign in through it). Removing the password points it at the zone
//   again, unless a fallback for an outage is in force.
//
// Teardowns run in the background, one at a time per site. A teardown that
// fails keeps its record of what is left (site.retired) and the next check
// finishes it. Blog removal waits for it (removed()), since the removal
// deletes that record with the site's other keys.
const config = require("../../config");
const client = require("../../models/client");
const site = require("./site");
const dns = require("./dns");

// How long one teardown may hold the site's teardown lock
const LOCK_S = 120;
// How long a removal waits for a teardown already under way
const WAIT_MS = 150 * 1000;

const lockKey = (blogID) => `blog:${blogID}:cdnSpike:teardown`;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// What a change means for the site's zone: "teardown" with the reason, a
// password change ("lock" or "unlock"), or null
function decide(blog, stored, former = {}) {
  if (!blog || blog.isDisabled || blog.isUnpaid)
    return { action: "teardown", reason: "site disabled or deleted" };

  const host = stored.host;
  const domain = String(blog.domain || "").toLowerCase();
  const formerDomain = String(former.domain || "").toLowerCase();
  if (formerDomain === host && domain !== host)
    return { action: "teardown", reason: "domain changed" };

  // The zone fetches pages from cdnorigin-<handle>, which follows the handle
  if (blog.handle && stored.handle && blog.handle !== stored.handle)
    return { action: "origin" };

  const locked = stored.locked === "1";
  if (blog.accessVersion && !locked) return { action: "lock" };
  if (!blog.accessVersion && locked) return { action: "unlock" };
  return null;
}

// Never rejects: a failure is logged, and the next change tries again
async function check(blogID, former = {}) {
  if (!config.bunny.secret || !blogID) return;
  try {
    if (await site.retired(blogID)) return background(blogID, "unfinished");

    const stored = await site.stored(blogID);
    if (!stored) return;

    const blog = await require("../../models/blog/get")({ id: blogID });
    const decision = decide(blog, stored, former);
    if (!decision) return;

    if (decision.action === "teardown")
      return background(blogID, decision.reason);

    if (decision.action === "origin") return await origin(blogID, stored, blog);

    await password(blogID, stored, decision.action === "lock");
  } catch (err) {
    console.error("[cdn-spike] lifecycle", blogID, err.message);
  }
}

// Points the site's record at the proxy while it has a password, and back at
// its zone once it hasn't. The flag changes only once the record has moved,
// so a failed DNS change is tried again on the next check. A site whose
// record isn't ours (setup --no-dns) can't be moved: its runs keep the
// bypass on, so its pages still reach the password check.
async function password(blogID, stored, locked) {
  const records = dns.records();
  if (locked) {
    if (stored.edge) await records.fallback(stored.edge);
    else console.error("[cdn-spike] password set, no record to move", blogID);
    await client.hSet(site.key(blogID), "locked", "1");
    console.log("[cdn-spike] password set: readers reach the proxy", blogID);
  } else {
    if (stored.edge && stored.fallback !== "1")
      await records.point(stored.edge, stored.name + ".b-cdn.net");
    await client.hDel(site.key(blogID), "locked");
    console.log("[cdn-spike] password removed: readers reach the zone", blogID);
  }
}

// Points the zone at the origin-only host of the site's new handle. The
// handle is stored once the zone has it, so a failure is tried again.
async function origin(blogID, stored, blog) {
  const { originHost } = require("./index");
  await require("./api").call(`/pullzone/${stored.zoneID}`, {
    OriginUrl: "https://" + originHost(blog.handle),
  });
  await client.hSet(site.key(blogID), "handle", blog.handle);
  console.log("[cdn-spike] handle changed: zone fetches from", blog.handle);
}

function background(blogID, reason) {
  teardown(blogID, reason).catch((err) =>
    console.error("[cdn-spike] teardown", blogID, err.message)
  );
}

// Resolves false when another teardown holds the lock
async function teardown(blogID, reason) {
  const won = await client.set(lockKey(blogID), "1", { NX: true, EX: LOCK_S });
  if (!won) return false;
  try {
    if (!(await site.stored(blogID)) && !(await site.retired(blogID)))
      return true;
    console.log("[cdn-spike] taking the zone down:", reason, blogID);
    await require("./setup").teardown({
      blogID,
      log: (...args) => console.log("[cdn-spike] teardown", blogID, ...args),
    });
    return true;
  } finally {
    await client.del(lockKey(blogID));
  }
}

// For blog removal, before it deletes the site's keys: takes the zone down,
// waiting for a teardown already under way. Rejects if it can't, so the
// removal stops and is resumed later.
async function removed(blogID) {
  if (!(await site.stored(blogID)) && !(await site.retired(blogID))) return;
  const started = Date.now();
  for (;;) {
    if (await teardown(blogID, "site deleted")) return;
    if (Date.now() - started > WAIT_MS)
      throw new Error("a CDN teardown is still under way");
    await wait(2000);
  }
}

module.exports = { check, decide, removed };
