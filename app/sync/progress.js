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
//     syncing, syncStartedAt
//                a client mirroring its changes into the folder: paths
//                queued so far in this sync (no total is known), and when
//                it began. Shown in preference to the build while it lasts,
//                and kept apart so a sync can't reset the build's count.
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

const PREFIX = "progress:";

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
    return {
      phase: "syncing",
      done: mirrored,
      startedAt: Number.isFinite(syncStartedAt) ? syncStartedAt : Date.now(),
      build,
    };
  }

  return build ? { phase: "building", ...build } : null;
}

async function get(blogID) {
  return parse(await client.hGetAll(key(blogID)));
}

// The progress of each blog, in order, in one round trip
async function getMany(blogIDs) {
  if (!blogIDs.length) return [];

  const multi = client.multi();
  for (const blogID of blogIDs) multi.hGetAll(key(blogID));

  return (await multi.exec()).map(parse);
}

// Whether a write for the blog is allowed now, so callers can skip work
// (reading the queue's length) when it isn't
function due(blogID, now = Date.now()) {
  return now - (lastWrite.get(blogID) || 0) >= THROTTLE_MS;
}

async function write(blogID, progress, now) {
  lastWrite.set(blogID, now);

  const multi = client.multi();

  // A sync's mirroring and the build keep their own fields, so neither
  // resets the other's count
  if (progress.phase === "building") {
    multi
      .hSet(key(blogID), {
        done: String(progress.done),
        total: String(progress.total),
        startedAt: String(progress.startedAt),
      })
      .hDel(key(blogID), ["syncing", "syncStartedAt"]);
  } else {
    multi.hSet(key(blogID), {
      syncing: String(progress.done),
      syncStartedAt: String(progress.startedAt),
    });
  }

  multi
    .expire(key(blogID), TTL_SECONDS)
    .publish(channel(blogID), PREFIX + JSON.stringify(progress));

  await multi.exec();
}

// While a sync queues its paths: done is how many it has queued so far. Shows
// nothing until there are more than THRESHOLD. Never rejects.
async function syncing(blogID, done, startedAt, now = Date.now()) {
  if (done <= THRESHOLD || !due(blogID, now)) return;

  try {
    await write(
      blogID,
      { phase: "syncing", done, startedAt: startedAt || now },
      now
    );
  } catch (err) {
    log(blogID, "could not write", err.message || err);
  }
}

// While the build queue is worked through: done paths are built and total is
// those plus the ones still queued. A backlog of THRESHOLD or fewer shows
// nothing: resolves to false then, so the caller can clear what a sync's
// mirroring left. force skips the throttle, for the end of a slice. Never
// rejects.
async function building(blogID, progress, options = {}) {
  const now = options.now || Date.now();

  if (progress.total <= THRESHOLD) return false;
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

// A sync has finished mirroring (the build queue's slice runs under the same
// lock): drops its count, and shows the build's again if there is one, else
// nothing. progress is what get() read. Never rejects.
async function endSyncing(blogID, progress) {
  if (!progress || progress.phase !== "syncing") return;

  try {
    if (!progress.build) return await clear(blogID);

    await client
      .multi()
      .hDel(key(blogID), ["syncing", "syncStartedAt"])
      .publish(
        channel(blogID),
        PREFIX + JSON.stringify({ phase: "building", ...progress.build })
      )
      .exec();
  } catch (err) {
    log(blogID, "could not end syncing", err.message || err);
  }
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
  const { build, ...rest } = state;
  return rest;
}

module.exports = {
  shown,
  get,
  getMany,
  due,
  syncing,
  building,
  endSyncing,
  clear,
  forPage,
  parse,
  key,
  channel,
  PREFIX,
  THRESHOLD,
  THROTTLE_MS,
  TTL_SECONDS,
};
