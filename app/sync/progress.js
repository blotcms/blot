const client = require("models/client");
const clfdate = require("helper/clfdate");

// How far along a blog's sync is, for the progress bars on the site page and
// the Sites list. A small hash, replaced as the work moves on:
//
//   blog:<id>:sync:progress
//     done, total, startedAt
//                the build queue being worked through: paths built so far in
//                this backlog, those plus the ones still queued, and when the
//                backlog began (ms), for the time left
//     syncing, syncStartedAt, syncingTotal, syncAt
//                a client mirroring its changes into the folder: paths
//                queued so far (counted across every sync lock until the
//                transfer ends, so a client which sends each change as its
//                own request still adds up), when it began, the total the
//                client expects (optional: set by expect(), raised by
//                expectMore(), absent when the client can't tell), and when
//                a path was last queued (ms). Shown in preference to the
//                build while it lasts, and kept apart so a sync can't reset
//                the build's count.
//                The transfer ends when a slice of the build queue starts
//                (endSyncing), unless the client said more is coming (the
//                total is above the count) and a path was queued in the
//                last IDLE_MS. A build never removes or resets it: the page
//                shows the transfer while it lasts, the build carried beside it.
//
// The hash expires an hour after its last write, so a process killed mid-sync
// can't leave a bar up for good. Each change is also published on the blog's
// sync:status:<id> channel as "progress:" and the JSON of the hash, or
// "progress:null" when it ends, so the dashboard can tell it from the text
// messages sharing the channel (sync/messenger.js). It is not a status: it is
// never stored with Blog.setStatus.
//
// Nothing here may break a sync: every write logs a failure and carries on.

// Backlogs of this many paths or fewer show no bar, so an ordinary edit never
// flashes one
const THRESHOLD = 20;

// A blog's hash and publishes are written at most this often
const THROTTLE_MS = 1000;

const TTL_SECONDS = 60 * 60;

// A transfer which expects more paths is over once none has been queued for
// this long, as when its client gave up
const IDLE_MS = 60 * 1000;

const PREFIX = "progress:";

const BUILD_FIELDS = ["done", "total", "startedAt"];

const SYNCING_FIELDS = ["syncing", "syncStartedAt", "syncingTotal", "syncAt"];

// When each blog's progress was last written by this process
const lastWrite = new Map();

function key(blogID) {
  return "blog:" + blogID + ":sync:progress";
}

function channel(blogID) {
  return "sync:status:" + blogID;
}

function log(...args) {
  console.log(clfdate(), "Sync progress:", ...args);
}

// The hash as { phase, done, total?, startedAt }, or null if it holds no
// progress
function parse(hash) {
  if (!hash) return null;

  const mirrored = Number(hash.syncing);
  const total = Number(hash.total);
  const hasBuild = hash.total !== undefined && Number.isFinite(total);
  const done = Number(hash.done);
  const startedAt = Number(hash.startedAt);

  // The backlog's build, kept while a sync mirrors more into the folder
  const build = hasBuild
    ? {
        done: Number.isFinite(done) ? done : 0,
        total: Math.max(total, Number.isFinite(done) ? done : 0),
        startedAt: Number.isFinite(startedAt) ? startedAt : Date.now(),
      }
    : null;

  if (hash.syncing !== undefined && Number.isFinite(mirrored)) {
    const syncStartedAt = Number(hash.syncStartedAt);
    const syncAt = Number(hash.syncAt);
    const expected = Number(hash.syncingTotal);
    const state = {
      phase: "syncing",
      done: mirrored,
      startedAt: Number.isFinite(syncStartedAt) ? syncStartedAt : Date.now(),
      syncAt: Number.isFinite(syncAt) ? syncAt : 0,
      build,
    };

    // Never less than the count
    if (hash.syncingTotal !== undefined && Number.isFinite(expected))
      state.total = Math.max(expected, mirrored);

    return state;
  }

  return build ? { phase: "building", ...build } : null;
}

// What is worth showing: a transfer of THRESHOLD paths or fewer (counting
// the total the client expects) shows no bar, so an ordinary edit never
// flashes one, though its count is kept for the next path. The build kept
// beside it shows instead.
function visible(state) {
  if (!state || state.phase !== "syncing") return state;
  if (Math.max(state.done, state.total || 0) > THRESHOLD) return state;
  return state.build ? { phase: "building", ...state.build } : null;
}

// The hash as stored, including a small transfer's count, for the build
// queue to end it
async function read(blogID) {
  return parse(await client.hGetAll(key(blogID)));
}

async function get(blogID) {
  return visible(await read(blogID));
}

// The progress of each blog, in order, in one round trip
async function getMany(blogIDs) {
  if (!blogIDs.length) return [];

  const multi = client.multi();
  for (const blogID of blogIDs) multi.hGetAll(key(blogID));

  return (await multi.exec()).map((hash) => visible(parse(hash)));
}

// Whether a write for the blog is allowed now, so callers can skip work
// (reading the queue's length) when it isn't
function due(blogID, now = Date.now()) {
  return now - (lastWrite.get(blogID) || 0) >= THROTTLE_MS;
}

async function write(blogID, progress, now) {
  lastWrite.set(blogID, now);

  // The build and a transfer's mirroring keep their own fields, and only the
  // transfer's own end removes its fields, so a build slice never resets its
  // count. While a transfer is active the page keeps showing it, with this
  // build carried beside it.
  const results = await client
    .multi()
    .hSet(key(blogID), {
      done: String(progress.done),
      total: String(progress.total),
      startedAt: String(progress.startedAt),
    })
    .expire(key(blogID), TTL_SECONDS)
    .hGetAll(key(blogID))
    .exec();

  const state = visible(parse(results[2]));
  const message = state && state.phase === "syncing" ? shown(state) : progress;
  await client.publish(channel(blogID), PREFIX + JSON.stringify(message));
}

// Publishes the transfer's state, at most once a second
async function publishSyncing(blogID, hash, now) {
  const state = visible(parse(hash));
  if (!state || state.phase !== "syncing" || !due(blogID, now)) return;

  lastWrite.set(blogID, now);
  await client.publish(channel(blogID), PREFIX + JSON.stringify(shown(state)));
}

// A sync has queued one more path. The count is kept in Redis, so it carries
// on across sync locks (iCloud sends each change as its own request) until
// the transfer ends (endSyncing). One round trip for the count; the dashboard
// is told at most once a second, and nothing shows until there are more than
// THRESHOLD paths (or a total above it). Never rejects.
async function syncing(blogID, options = {}) {
  const now = options.now || Date.now();

  try {
    const results = await client
      .multi()
      .hIncrBy(key(blogID), "syncing", 1)
      .hSetNX(key(blogID), "syncStartedAt", String(now))
      .hSet(key(blogID), "syncAt", String(now))
      .expire(key(blogID), TTL_SECONDS)
      .hGetAll(key(blogID))
      .exec();

    await publishSyncing(blogID, results[4], now);
  } catch (err) {
    log(blogID, "could not write", err.message || err);
  }
}

// A client tells how many paths the transfer will have in all: the total
// becomes n if that is more than it was, so the bar reads "x of y" and a big
// transfer shows from its first path. May be called again as the client
// learns more. Never rejects.
async function expect(blogID, total, options = {}) {
  const now = options.now || Date.now();
  if (!Number.isFinite(total) || total <= 0) return;

  try {
    const current = Number(await client.hGet(key(blogID), "syncingTotal"));

    const multi = client.multi();
    if (!(current >= total))
      multi.hSet(key(blogID), "syncingTotal", String(Math.floor(total)));
    // Starts the transfer, with nothing counted yet
    multi
      .hSetNX(key(blogID), "syncing", "0")
      .hSetNX(key(blogID), "syncStartedAt", String(now))
      .hSet(key(blogID), "syncAt", String(now))
      .expire(key(blogID), TTL_SECONDS)
      .hGetAll(key(blogID));

    const results = await multi.exec();
    await publishSyncing(blogID, results[results.length - 1], now);
  } catch (err) {
    log(blogID, "could not write", err.message || err);
  }
}

// A client has learned of n more paths than it had told of: raises the total
// by n (from the larger of the total and the count). Never rejects.
async function expectMore(blogID, more, options = {}) {
  if (!Number.isFinite(more) || more <= 0) return;

  try {
    const [total, count] = await client.hmGet(key(blogID), [
      "syncingTotal",
      "syncing",
    ]);
    const base = Math.max(Number(total) || 0, Number(count) || 0);
    await expect(blogID, base + Math.floor(more), options);
  } catch (err) {
    log(blogID, "could not write", err.message || err);
  }
}

// A client which knows how many paths it has still to send (iCloud's
// macserver says so with each change, as it sends them one request at a
// time) sets the total to the count so far plus those. Unlike expect(), this
// can lower the total: the client's figure shrinks when a change turns out to
// need no path (a file already current), and the bar must not wait for paths
// that never come. With none left the transfer ends now, rather than when the
// build queue next looks. A small batch, which would show no bar, starts no
// total. Never rejects.
async function expectRemaining(blogID, remaining, options = {}) {
  const now = options.now || Date.now();
  if (!Number.isFinite(remaining) || remaining < 0) return;

  try {
    const [total, count] = await client.hmGet(key(blogID), [
      "syncingTotal",
      "syncing",
    ]);
    const expecting = total !== null && total !== undefined;
    const next = (Number(count) || 0) + Math.floor(remaining);

    if (!remaining) {
      if (!expecting) return;
      const state = await read(blogID);
      if (state && state.phase === "syncing")
        await endSyncing(blogID, { ...state, total: state.done }, now);
      return;
    }

    if (!expecting && next <= THRESHOLD) return;
    if (expecting && Number(total) === next) return;

    const results = await client
      .multi()
      .hSet(key(blogID), "syncingTotal", String(next))
      // Starts the transfer, with nothing counted yet
      .hSetNX(key(blogID), "syncing", "0")
      .hSetNX(key(blogID), "syncStartedAt", String(now))
      .hSet(key(blogID), "syncAt", String(now))
      .expire(key(blogID), TTL_SECONDS)
      .hGetAll(key(blogID))
      .exec();

    await publishSyncing(blogID, results[results.length - 1], now);
  } catch (err) {
    log(blogID, "could not write", err.message || err);
  }
}

// A client has finished its transfer: the total it expected comes down to
// the count, so a transfer which queued fewer paths than it said (a download
// which found its file unchanged) ends at the next slice rather than waiting
// out IDLE_MS. Does nothing without a total above the count. Never rejects.
async function settle(blogID) {
  try {
    const [total, count] = await client.hmGet(key(blogID), [
      "syncingTotal",
      "syncing",
    ]);
    if (total === null || total === undefined || count === null) return;
    if (!(Number(total) > Number(count))) return;
    await client.hSet(key(blogID), "syncingTotal", String(Number(count)));
  } catch (err) {
    log(blogID, "could not settle", err.message || err);
  }
}

// While the build queue is worked through: done paths are built and total is
// those plus the ones still queued. A backlog of THRESHOLD or fewer shows
// nothing: resolves to false then, so the caller can clear what a sync's
// mirroring left (it resolves to true while a transfer is active, which this
// never ends or resets). force skips the throttle, for the end of a slice. Never
// rejects.
async function building(blogID, progress, options = {}) {
  const now = options.now || Date.now();

  if (progress.total <= THRESHOLD) {
    // Not while a transfer is active: the caller would clear its count. A
    // build too small to show is dropped from beside it.
    try {
      if (await client.hExists(key(blogID), "syncing")) {
        await client.hDel(key(blogID), BUILD_FIELDS);
        return true;
      }
    } catch (err) {
      log(blogID, "could not write", err.message || err);
    }
    return false;
  }
  if (!options.force && !due(blogID, now)) return true;

  try {
    await write(
      blogID,
      {
        phase: "building",
        done: progress.done,
        total: progress.total,
        startedAt: progress.startedAt || now,
      },
      now
    );
  } catch (err) {
    log(blogID, "could not write", err.message || err);
  }

  return true;
}

// A slice of the build queue has started: the transfer is over, so drops its
// count and shows the build's again if there is one, else nothing. Not when
// the client said more is coming (the total is above the count) and a path
// was queued in the last IDLE_MS: the count then carries on across slices.
// progress is what read() gave. Resolves to whether it ended. Never rejects.
async function endSyncing(blogID, progress, now = Date.now()) {
  if (!progress || progress.phase !== "syncing") return false;

  if (progress.total > progress.done && now - (progress.syncAt || 0) < IDLE_MS)
    return false;

  try {
    if (!progress.build) {
      await clear(blogID);
      return true;
    }

    await client
      .multi()
      .hDel(key(blogID), SYNCING_FIELDS)
      .publish(
        channel(blogID),
        PREFIX + JSON.stringify({ phase: "building", ...progress.build })
      )
      .exec();
    return true;
  } catch (err) {
    log(blogID, "could not end syncing", err.message || err);
    return false;
  }
}

// The build is over (its queue emptied, or what is left is too small to
// show): an active transfer stays, as does what the dashboard shows of it,
// and only the build's fields go; with none, the hash goes and the bar ends.
// Never rejects.
async function endBuild(blogID) {
  try {
    const state = await read(blogID);
    if (state && state.phase === "syncing") {
      await client.hDel(key(blogID), BUILD_FIELDS);
      return;
    }
  } catch (err) {
    log(blogID, "could not end the build", err.message || err);
  }

  await clear(blogID);
}

// The work is over: deletes the hash and, if there was one, tells the
// dashboard. Never rejects.
async function clear(blogID) {
  lastWrite.delete(blogID);

  try {
    const deleted = await client.del(key(blogID));
    if (deleted) await client.publish(channel(blogID), PREFIX + "null");
  } catch (err) {
    log(blogID, "could not clear", err.message || err);
  }
}

// What the dashboard shows for the progress: the label, and the bar's value
// and max (none while the total is unknown). js/sync-progress.js does the
// same in the browser; keep them in step.
const MIN_ESTIMATE_DONE = 10;
const MIN_ESTIMATE_MS = 10 * 1000;

function number(n) {
  return Number(n).toLocaleString("en-US");
}

// The time left, once there is enough to go on: after 10 files and 10 s
function timeLeft(progress, now) {
  const elapsed = now - progress.startedAt;
  if (progress.done < MIN_ESTIMATE_DONE || elapsed < MIN_ESTIMATE_MS) return "";

  const ms = (elapsed / progress.done) * (progress.total - progress.done);
  const minutes = Math.round(ms / 60000);

  if (ms < 45 * 1000) return "less than a minute left";
  if (minutes < 60) return "about " + Math.max(1, minutes) + " min left";

  const hours = Math.round(ms / 3600000);
  return "about " + hours + (hours === 1 ? " hour" : " hours") + " left";
}

function forPage(progress, now = Date.now()) {
  if (!progress) return null;

  if (progress.phase === "syncing" && progress.total) {
    return {
      indeterminate: false,
      value: progress.done,
      max: progress.total,
      label:
        "Syncing changes — " +
        number(progress.done) +
        " of " +
        number(progress.total),
    };
  }

  if (progress.phase === "syncing") {
    return {
      indeterminate: true,
      label:
        "Syncing changes — " +
        number(progress.done) +
        (progress.done === 1 ? " file" : " files") +
        " so far",
    };
  }

  const left = timeLeft(progress, now);
  return {
    indeterminate: false,
    value: progress.done,
    max: progress.total,
    label:
      "Building posts — " +
      number(progress.done) +
      " of " +
      number(progress.total) +
      (left ? ", " + left : ""),
  };
}

// What get() read, as the state the dashboard shows and the channel carries:
// without the build kept beside a sync's count. null if there is none.
function shown(state) {
  if (!state) return null;
  const { build, syncAt, ...rest } = state;
  return rest;
}

module.exports = {
  endBuild,
  shown,
  get,
  read,
  getMany,
  due,
  syncing,
  expect,
  expectMore,
  expectRemaining,
  settle,
  building,
  endSyncing,
  clear,
  forPage,
  parse,
  key,
  channel,
  PREFIX,
  THRESHOLD,
  IDLE_MS,
  THROTTLE_MS,
  TTL_SECONDS,
};
