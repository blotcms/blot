// Lists the directories that changed in the last few minutes, again and
// again, every 500ms, and syncs a blog as soon as one of its listings differs
// from the last (#2847).
//
// Why, beside changes.list, the search and the webhook: in trials on
// drivetest (20 Nov 2026) a directory's own listing showed a change 1-2s
// before changes.list did, and walks started by a webhook created new
// folders 0.19s and 1.09s before any other source had them. Listing every
// directory of every blog that often is out of the question, but changes
// cluster: a folder being written to (a drag and drop, a bulk upload, a run
// of edits) gets its next change seconds after its last. So the directories
// any source saw change (database/recent.js) are listed until they have been
// quiet for five minutes, and new folders that appear in them are added.
//
// The first listing of a directory only notes what is there: the source that
// made it recent has already recorded that change. Each later difference
// records the directory as changed with source "recent" (so the live line's
// seen_by= says when this poller saw it first) and runs the blog's sync.
//
// Rate: at most LISTINGS_PER_SECOND files.list calls per service account,
// counting every page of a large directory, for the newest MAX_DIRS
// directories, so a round takes longer than 500ms only when it made more
// than 8 calls. Drive allows far more listings
// per service account than that (a walk lists 16 directories at once).
const clfdate = require("../../../helper/clfdate");
const database = require("../database");
const driveReaddir = require("../sync/util/driveReaddir");
const filePrefetch = require("../util/prefetch");
const rateLimit = require("./rateLimit");

const EVERY_MS = 500;
const LISTINGS_PER_SECOND = 16;
const MAX_DIRS = 16;
// A listing that takes longer is cancelled and given up on for this round,
// so one slow or hung request can't stall the poller:
// googleapis sets no timeout, and single listings of a 100-item directory
// took 6-8s in production (20 Nov 2026)
const LISTING_TIMEOUT_MS = 5 * 1000;
// How often each service account's poller logs what it has done
const STATS_EVERY_MS = 60 * 1000;

const FOLDER = "application/vnd.google-apps.folder";

const prefix = () => `${clfdate()} Google Drive recent:`;

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal.aborted || ms <= 0) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

// Lists a directory through its own object in place of the client, counting
// each files.list call (every page included, for the rate) and cancelling the
// request once ms have passed. That object must never change the client
// itself: it is shared by every sync in the process (cachedAuth.js), and
// googleapis won't let files be replaced on a copy, so assigning a wrapper
// there once replaced every files.list in the process with one that called
// itself. driveReaddir only calls files.list. The cancelled request stops, so
// no later pages are fetched; the race gives up on a readdir that ignores
// the signal.
const listWithin = async (readdir, drive, dirId, ms, count) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  timer.unref?.();
  const client = {
    files: {
      list: (params, options = {}) => {
        count();
        return drive.files.list(params, {
          ...options,
          signal: controller.signal,
        });
      },
    },
  };
  const timedOut = new Promise((resolve, reject) =>
    controller.signal.addEventListener(
      "abort",
      () =>
        reject(
          Object.assign(new Error("Listing timed out"), { timedOut: true })
        ),
      { once: true }
    )
  );
  timedOut.catch(() => {});
  try {
    return await Promise.race([readdir(client, dirId), timedOut]);
  } catch (err) {
    if (controller.signal.aborted) err.timedOut = true;
    throw err;
  } finally {
    clearTimeout(timer);
  }
};

// What a listing says, to tell when it changes
const fingerprint = (items) =>
  items
    .map((item) =>
      [
        item.id,
        item.name,
        item.mimeType,
        item.modifiedTime,
        item.md5Checksum || "",
        item.size || "",
      ].join("|")
    )
    .sort()
    .join("\n");

// Starts downloading each file whose bytes changed since the last listing
// (util/prefetch.js), as changes.list and the search do: when this poller
// sees a change first, the sync it starts would otherwise download the file
// only once it had the folder lock and had listed the directory again. Only
// files with an md5Checksum, so never a Doc or a folder.
const prefetchChanged = (prefetch, drive, before, items) => {
  const md5Before = new Map();
  for (const line of before.split("\n")) {
    const fields = line.split("|");
    md5Before.set(fields[0], fields[4]);
  }
  for (const item of items) {
    if (!item.md5Checksum || item.md5Checksum === md5Before.get(item.id))
      continue;
    if (item.mimeType?.startsWith("application/vnd.google-apps.")) continue;
    prefetch.start(drive, {
      id: item.id,
      md5Checksum: item.md5Checksum,
      size: item.size,
    });
  }
};

// Lists the recent directories until the signal aborts. onChanged(
// serviceAccountId, [{ blogID, dirId, folders }]) is called with each round's
// changed directories, folders being the ids of the folders now in each.
module.exports = async function pollRecentFolders(
  serviceAccountId,
  drive,
  signal = new AbortController().signal,
  {
    onChanged,
    everyMs = EVERY_MS,
    readdir = driveReaddir,
    now = () => Date.now(),
    listingTimeoutMs = LISTING_TIMEOUT_MS,
    statsEveryMs = STATS_EVERY_MS,
    prefetch = filePrefetch,
    backoff = rateLimit.backoff(),
  } = {}
) {
  if (!serviceAccountId || !drive || !onChanged) {
    throw new Error("Missing required arguments for pollRecentFolders");
  }

  // "<blogID> <dirId>" -> the fingerprint of its last listing
  const last = new Map();

  // Counts each files.list call, every page included, for the rate
  let calls = 0;
  const count = () => {
    calls += 1;
  };
  // Directories whose last listing failed, so a folder that keeps failing
  // (gone, or shared no longer) logs once, not every round
  const failing = new Set();

  // Logged every statsEveryMs, then reset
  const stats = {
    rounds: 0,
    listings: 0,
    changed: 0,
    errors: 0,
    timeouts: 0,
    slowestMs: 0,
  };
  let statsAt = now();
  const logStats = () => {
    console.log(
      prefix(),
      `client_id=${serviceAccountId}`,
      ...Object.entries(stats).map(([name, value]) => `${name}=${value}`)
    );
    for (const name of Object.keys(stats)) stats[name] = 0;
    statsAt = now();
  };

  while (!signal.aborted) {
    const startedAt = now();
    stats.rounds += 1;
    let dirs = [];
    // The refusal, if a listing this round was refused as rate limited
    let rateLimited = null;
    calls = 0;
    try {
      dirs = await database.recent.list(serviceAccountId, MAX_DIRS, now());
      const listed = new Set(
        dirs.map(({ blogID, dirId }) => blogID + " " + dirId)
      );
      for (const member of last.keys())
        if (!listed.has(member)) last.delete(member);
      for (const member of failing)
        if (!listed.has(member)) failing.delete(member);

      const results = await Promise.all(
        dirs.map(async ({ blogID, dirId }) => {
          const listingStartedAt = now();
          try {
            const items = await listWithin(
              readdir,
              drive,
              dirId,
              listingTimeoutMs,
              count
            );
            failing.delete(blogID + " " + dirId);
            stats.listings += 1;
            stats.slowestMs = Math.max(
              stats.slowestMs,
              now() - listingStartedAt
            );
            return { blogID, dirId, items };
          } catch (err) {
            if (rateLimit.isRateLimited(err)) rateLimited = err;
            if (err.timedOut) stats.timeouts += 1;
            else {
              // A folder gone from Drive is the other sources' to apply
              stats.errors += 1;
              const member = blogID + " " + dirId;
              if (!failing.has(member))
                console.error(
                  prefix(),
                  `client_id=${serviceAccountId} blog=${blogID} dir=${dirId} listing failed:`,
                  err.message
                );
              failing.add(member);
            }
            return null;
          }
        })
      );

      const changed = [];
      for (const result of results) {
        if (!result) continue;
        const { blogID, dirId, items } = result;
        const member = blogID + " " + dirId;
        const print = fingerprint(items);
        const before = last.get(member);
        last.set(member, print);
        if (before === undefined || before === print) continue;
        prefetchChanged(prefetch, drive, before, items);
        changed.push({
          blogID,
          dirId,
          folders: items
            .filter((item) => item.mimeType === FOLDER)
            .map((item) => item.id),
        });
      }

      stats.changed += changed.length;
      if (changed.length) await onChanged(serviceAccountId, changed);
    } catch (err) {
      console.error(
        prefix(),
        `client_id=${serviceAccountId} poll failed:`,
        err.message
      );
    }

    if (now() - statsAt >= statsEveryMs) logStats();

    if (rateLimited) {
      const wait = backoff.next();
      console.error(
        prefix(),
        `client_id=${serviceAccountId} rate limited`,
        `reason=${rateLimit.reasonOf(rateLimited)}`,
        `refusals=${backoff.refusals}`,
        `waiting=${wait}ms`
      );
      await sleep(wait, signal);
      continue;
    }
    backoff.reset();

    const round = Math.max(
      everyMs,
      Math.ceil((Math.max(calls, dirs.length) / LISTINGS_PER_SECOND) * 1000)
    );
    await sleep(round - (now() - startedAt), signal);
  }

  // What the last part of a minute did, once the lease is lost
  if (stats.rounds) logStats();
};

module.exports.fingerprint = fingerprint;
