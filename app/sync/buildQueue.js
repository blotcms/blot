const alarm = require("../helper/alarm");
const clfdate = require("../helper/clfdate");
const pathNormalizer = require("../helper/pathNormalizer");
const { isRedisUnavailableError } = require("../helper/redisUnavailable");
const client = require("../models/client");
const Blog = require("../models/blog");
const folderLock = require("./lock");
const drain = require("../helper/drain");
const progress = require("./progress");

// The paths of a blog's folder which have changed and still need building. A
// client mirrors its changes into the folder and queues each changed path
// (folder.queue in sync/index.js) before it saves its cursor, so the client no
// longer waits for the builds: the queue holds that work until it is done, and
// survives a deploy. The paths are built in short slices under the folder
// lock: at the end of the sync which queued them (a small sync's own paths
// first, so a single edit is live before the lock is released), then by the
// alarm below, which any process that runs jobs claims. Each process builds
// slices of up to ALARM_CONCURRENCY blogs at once, so a backlog in one blog
// doesn't keep the others waiting, and its slices share PROCESS_BUILDS builds.
//
// Keys, under the blog's namespace so deleting the blog removes them:
//   blog:<id>:build:queue     sorted set: path -> when it was queued (ms), or
//                             0 for a template path, so templates come first
//   blog:<id>:build:since     when the queue last went from empty to not
//                             empty (ms): the start of the rename window
//   blog:<id>:build:incoming  set of paths queued without the folder lock
//                             (queueUnlocked), moved into the queue under it
// and the alarm alarm:due:build-queue, one per blog.
//
// THE LOCK INVARIANT: paths go into the queue only while holding the blog's
// folder lock (add), and a slice removes a path once its build has settled,
// also under the lock. So nothing can queue a path again while it is being
// built, and removing it after the build never loses a newer request for it.
// Callers without the lock use queueUnlocked, whose paths wait in a separate
// set until a slice moves them into the queue under the lock.
//
// There is no attempt counter per path: a slice killed part way leaves its
// paths queued for the alarm to resume, and a file which crashes the process
// as it builds is set aside by sync/update/stalledBuilds.js (BUILD_STALLED
// after repeated attempts; a file with a leftover attempt builds alone).

// How many builds a slice runs at once (sync/update/sequence.js serialises
// everything but the build itself)
const CONCURRENCY = 4;

// How many builds the slices of one process run at once, between them. The
// alarm runs slices of up to ALARM_CONCURRENCY blogs at once, so one blog's
// backlog doesn't hold up the others', and a sync builds its own slice too;
// this cap keeps the memory builds take to what one slice used before.
const PROCESS_BUILDS = 4;

// How many blogs' slices the alarm runs at once in each process
const ALARM_CONCURRENCY = 3;

// How often a slice waiting for one of the process's builds looks at whether
// it should stop instead (a deploy's drain, its time, someone wanting the lock)
const SLOT_CHECK_MS = 1000;

// A slice stops starting builds after this long, or this many files, and
// waits for those in flight, so the lock is given up regularly and another
// blog's slice gets its turn
const SLICE_MS = 15 * 1000;
const SLICE_FILES = 200;

// A slice counts what is left in the queue for the progress bar only after
// building this many paths, so an ordinary edit never reads it
const MIN_COUNTED = 5;

// How many paths a slice reads from the queue at a time
const BATCH = 20;

// How long to wait before looking again while the blog's folder is locked
const RETRY_MS = 15 * 1000;

// After a slice that ended because someone wanted the lock, how long the
// worker stays away so they get it. Longer than followUpSync's 5 s retry and
// iCloud's Retry-After window.
const YIELD_MS = 10 * 1000;

function queueKey(blogID) {
  return "blog:" + blogID + ":build:queue";
}

function sinceKey(blogID) {
  return "blog:" + blogID + ":build:since";
}

function incomingKey(blogID) {
  return "blog:" + blogID + ":build:incoming";
}

function log(...args) {
  console.log(clfdate(), "Build queue:", ...args);
}

function isLocked(err) {
  return !!err && err.message === "Failed to acquire folder lock";
}

function cannotSync(err) {
  return !!err && /^Cannot sync blog /.test(err.message);
}

function isCancelled(err, signal) {
  return (signal && signal.aborted) || (!!err && err.code === "ECANCELED");
}

function normalize(paths) {
  paths = (paths || []).filter(Boolean);

  for (const path of paths) {
    if (typeof path !== "string")
      throw new TypeError("buildQueue: not a path " + path);
  }

  return [...new Set(paths.map((path) => pathNormalizer(path)))];
}

// The builds the process's slices may start between them (PROCESS_BUILDS),
// handed out in the order they were asked for
const slots = { free: PROCESS_BUILDS, waiting: [] };

// Resolves true once the caller holds one of the process's builds, which it
// must give back with releaseSlot, or false if none came free within ms
function acquireSlot(ms) {
  if (slots.free > 0) {
    slots.free--;
    return Promise.resolve(true);
  }

  return new Promise((resolve) => {
    const waiter = { resolve };
    waiter.timer = setTimeout(() => {
      slots.waiting.splice(slots.waiting.indexOf(waiter), 1);
      resolve(false);
    }, ms);
    slots.waiting.push(waiter);
  });
}

function releaseSlot() {
  const waiter = slots.waiting.shift();

  if (!waiter) {
    slots.free++;
    return;
  }

  // Handed straight to the next in line
  clearTimeout(waiter.timer);
  waiter.resolve(true);
}

const alarms = alarm(
  "build-queue",
  async function (blogID) {
    await run(blogID);
  },
  // A slice renews its claim every 5 s, so a process killed part way (an
  // OOM kill, a crash) leaves the rest to another within about 15 s. Up to
  // ALARM_CONCURRENCY blogs' slices run at once, sharing PROCESS_BUILDS.
  { pollMs: 2000, leaseMs: 15 * 1000, concurrency: ALARM_CONCURRENCY }
);

// Queues paths of the blog to build. Only call it while holding the blog's
// folder lock (see THE LOCK INVARIANT above). A path already queued keeps its
// place. Sets the alarm due now, so some process builds the paths even if
// this one dies first. Rejects if Redis can't take them.
async function add(blogID, paths) {
  // Required when used: update/set leads back to sync/update, whose modules
  // would be read half loaded by whatever required this module first
  const { isTemplatePath } = require("./update/set");

  paths = normalize(paths);
  if (!paths.length) return;

  const now = Date.now();
  const multi = client
    .multi()
    .zAdd(
      queueKey(blogID),
      paths.map((path) => ({
        score: isTemplatePath(path) ? 0 : now,
        value: path,
      })),
      { condition: "NX" }
    )
    .set(sinceKey(blogID), String(now), { NX: true });

  await alarms.queueSet(multi, blogID, now).exec();
}

// Queues paths without holding the folder lock, for callers which can't take
// it (pendingRebuilds.queuePaths). They wait in their own set until a slice
// moves them into the queue (moveIncoming), under the lock.
async function queueUnlocked(blogID, paths) {
  paths = normalize(paths);
  if (!paths.length) return;

  const multi = client.multi().sAdd(incomingKey(blogID), paths);
  await alarms.queueSet(multi, blogID, Date.now()).exec();
}

// Moves the paths queued without the lock into the queue. Call it under the
// lock. A path queued again between the read and the removal is removed with
// the others, which is fine: it is in the queue, and none of it is built yet.
async function moveIncoming(blogID) {
  const incoming = await client.sMembers(incomingKey(blogID));
  if (!incoming || !incoming.length) return;

  await add(blogID, incoming);
  await client.sRem(incomingKey(blogID), incoming);
}

// Up to n queued paths, in queue order (templates first, then oldest first).
// Paths in options.first that are still queued come before the rest, in the
// order given.
async function next(blogID, n, options = {}) {
  if (!(n > 0)) return [];

  const first = normalize(options.first);
  const result = [];

  if (first.length) {
    const scores = await client.zmScore(queueKey(blogID), first);

    for (let i = 0; i < first.length && result.length < n; i++) {
      if (scores[i] !== null && scores[i] !== undefined) result.push(first[i]);
    }
  }

  if (result.length < n) {
    const taken = new Set(result);
    const rest = await client.zRange(
      queueKey(blogID),
      0,
      n - result.length + taken.size - 1
    );

    for (const path of rest) {
      if (result.length >= n) break;
      if (!taken.has(path)) result.push(path);
    }
  }

  return result;
}

async function remove(blogID, path) {
  await client.zRem(queueKey(blogID), pathNormalizer(path));
}

// How many paths wait to be built, counting those queued without the lock
async function size(blogID) {
  const [queued, incoming] = await client
    .multi()
    .zCard(queueKey(blogID))
    .sCard(incomingKey(blogID))
    .exec();
  return Number(queued) + Number(incoming);
}

// When the queue last went from empty to not empty (ms), or null
async function since(blogID) {
  const value = await client.get(sinceKey(blogID));
  const ms = Number(value);
  return value !== null && Number.isFinite(ms) ? ms : null;
}

// Which of paths are waiting to be built, as a Set of the normalized paths,
// for Fix(): a file whose entry is out of date because its build is pending
// is not a problem to repair. One round trip.
async function has(blogID, paths) {
  const normalized = normalize(paths);
  const found = new Set();
  if (!normalized.length) return found;

  const [scores, members] = await client
    .multi()
    .zmScore(queueKey(blogID), normalized)
    .smIsMember(incomingKey(blogID), normalized)
    .exec();

  normalized.forEach(function (path, i) {
    const score = scores[i];
    if ((score !== null && score !== undefined) || Number(members[i]) === 1)
      found.add(path);
  });

  return found;
}

async function clear(blogID) {
  await client
    .multi()
    .del(queueKey(blogID))
    .del(sinceKey(blogID))
    .del(incomingKey(blogID))
    .exec();
}

// Builds queued paths of the blog with folder.update, at most CONCURRENCY at
// once and within the process's PROCESS_BUILDS shared by every slice, inside
// a sync (the caller holds the folder lock; call it inside
// folder.run). Paths in options.first go first. Each path is removed from the
// queue once its update has settled, whether it built or failed, except when
// Redis is unavailable or the sync was cancelled: then no new build starts,
// those in flight finish, the rest stay queued and the error is thrown.
//
// Stops starting builds once the queue is empty, after options.ms (SLICE_MS)
// or options.files (SLICE_FILES), or when someone else wants the lock
// (folderLock.want). The paths in options.first are built whoever wants it,
// so a small sync's own changes are live before it releases the lock.
// Resolves to { built, remaining, wanted }.
//
// Moves renames' window back to when the queue began (folder.renamesSince),
// since a slice builds paths queued by earlier syncs.
async function buildSlice(blogID, folder, options = {}) {
  const startedAt = Date.now();
  const first = new Set(normalize(options.first));
  const { files = SLICE_FILES, ms = SLICE_MS } = options;
  const inFlight = new Map();
  // The paths this slice has built, whether or not they were removed
  const settled = new Set();
  let buffer = [];
  let built = 0;
  let stopError = null;
  let wanted = false;
  // The progress bar (./progress.js): paths built in this backlog, counting
  // earlier slices', and when the backlog began
  let finished = 0;
  let base = 0;
  let backlogStartedAt = startedAt;
  let shown = false;

  // Whoever wanted the lock before this slice has had their chance: they
  // set it again if they still find it held
  await folderLock.clearWanted(blogID);
  await moveIncoming(blogID);

  // Never fails the slice
  try {
    const prior = await progress.read(blogID);

    if (prior) {
      // The mirroring a sync did is over, and the build carries on from its
      // own count (if the sync only began the backlog, there is none)
      const build = prior.phase === "building" ? prior : prior.build;

      if (prior.phase === "syncing") {
        backlogStartedAt = prior.startedAt;
        if (!(await progress.endSyncing(blogID, prior)))
          await recheckTransfer(blogID, prior);
      }

      if (build) {
        base = build.done;
        backlogStartedAt = build.startedAt;
      }
      shown = !!build;
    }
  } catch (err) {
    log(blogID, "could not read progress", err.message || err);
  }

  const queuedSince = await since(blogID);
  if (queuedSince !== null && folder.renamesSince)
    folder.renamesSince(queuedSince);

  async function build(path) {
    try {
      await folder.update(path);
    } catch (err) {
      if (isRedisUnavailableError(err) || isCancelled(err, folder.signal)) {
        stopError = stopError || err;
        return;
      }
      // Any other error is about this file and would happen again
      folder.log(path, "Error building queued path", err.message || err);
    }

    try {
      await remove(blogID, path);
    } catch (err) {
      stopError = stopError || err;
      return;
    }

    finished++;
    await reportProgress();
  }

  // The bar: how many are built and how many are left. Reads the queue's
  // length only when a write is due. Never fails the slice.
  async function reportProgress(force) {
    if (!force && !progress.due(blogID)) return;

    // An ordinary edit builds a few paths: no reason to count the queue
    if (!force && !shown && base + finished < MIN_COUNTED) return;

    try {
      const done = base + finished;
      const left = await size(blogID);
      const show = await progress.building(
        blogID,
        { done, total: done + left, startedAt: backlogStartedAt },
        { force }
      );

      if (show) {
        shown = true;
      } else if (shown) {
        shown = false;
        await progress.endBuild(blogID);
      }
    } catch (err) {
      log(blogID, "could not report progress", err.message || err);
    }
  }

  // A path read while it was in flight is still listed, or was until its
  // build settled and it was removed
  function unstarted(path) {
    return !inFlight.has(path) && !settled.has(path);
  }

  // Whether any path is left to start: one read or unstarted, else the queue
  // is read again. A slice with nothing left mustn't wait for one of the
  // process's builds, which would keep the lock (and, at the end of a sync,
  // the edit it built) until the slice's time ran out.
  async function hasWork() {
    if (buffer.some(unstarted)) return true;
    const paths = await next(blogID, BATCH + inFlight.size, {
      first: [...first],
    });
    buffer = paths.filter(unstarted);
    return buffer.length > 0;
  }

  // While the slice waits for one of the process's builds: whether it should
  // start nothing more, for the reasons take() would stop it
  async function shouldStop() {
    if (stopError || drain.isDraining()) return true;
    if (folder.signal && folder.signal.aborted) {
      stopError = folder.signal.reason;
      return true;
    }
    if (built >= files || Date.now() - startedAt >= ms) return true;

    // The paths asked for first are built whoever wants the lock
    const path = buffer.find(unstarted);
    if (path === undefined ? first.size : first.has(path)) return false;

    if (await folderLock.isWanted(blogID)) {
      wanted = true;
      return true;
    }

    return false;
  }

  // The next path to build, or undefined once the slice should stop
  async function take() {
    if (stopError) return;

    // A deploy's drain (helper/drain) waits a limited time for this slice
    // before the process is killed. Starting nothing new from here, the slice
    // ends once the builds in flight do, the lock is released, and run()
    // leaves the alarm due now, so the next process carries on at once.
    if (drain.isDraining()) return;
    if (folder.signal && folder.signal.aborted) {
      stopError = folder.signal.reason;
      return;
    }

    buffer = buffer.filter(unstarted);

    if (!buffer.length) {
      const paths = await next(blogID, BATCH + inFlight.size, {
        first: [...first],
      });
      buffer = paths.filter(unstarted);
    }

    const path = buffer[0];
    if (path === undefined) return;

    if (built >= files || Date.now() - startedAt >= ms) return;

    if (!first.has(path)) {
      if (await folderLock.isWanted(blogID)) {
        wanted = true;
        return;
      }
    }

    // Stopped while this looked
    if (stopError) return;

    first.delete(path);
    buffer.shift();
    return path;
  }

  // Set once the slice, waiting for one of the process's builds, finds that
  // it should start nothing more
  let stopped = false;

  for (;;) {
    while (!stopped && inFlight.size < CONCURRENCY) {
      let path;
      let slot = false;

      try {
        // Each build takes one of the process's PROCESS_BUILDS, shared with
        // other blogs' slices. While none is free, look every SLOT_CHECK_MS
        // at whether to stop waiting.
        if (!(await hasWork())) break;

        slot = await acquireSlot(SLOT_CHECK_MS);

        if (!slot) {
          if (await shouldStop()) stopped = true;
          continue;
        }

        path = await take();
      } catch (err) {
        stopError = stopError || err;
      }

      if (path === undefined) {
        if (slot) releaseSlot();
        break;
      }

      built++;
      inFlight.set(
        path,
        build(path).finally(() => {
          releaseSlot();
          inFlight.delete(path);
          settled.add(path);
        })
      );
    }

    if (!inFlight.size) break;
    await Promise.race(inFlight.values());
  }

  if (stopError) throw stopError;

  const remaining = await size(blogID);

  // The queue is empty: the next path queued starts a new rename window.
  // Nothing else adds to it while this slice holds the lock.
  if (!remaining) {
    await client.del(sinceKey(blogID));
    if (shown) await progress.endBuild(blogID);
  } else if (shown || finished) {
    await reportProgress(true);
  }

  if (built)
    folder.log(
      "Built " + built + " queued paths, " + remaining + " left",
      "ms=" + (Date.now() - startedAt)
    );

  return { built, remaining, wanted };
}

// The alarm's handler: builds a slice of what is queued for the blog under
// its folder lock, then sets the alarm again if anything is left. While
// another sync holds the lock, the alarm is set to look again shortly.
// Rejects only if Redis is unavailable, so the alarm retries it.
async function run(blogID) {
  // Required when used: sync/index requires this module
  const sync = require("./index");

  if (!(await size(blogID))) return endIdleTransfer(blogID);

  // Skips sync's own retries while the lock is visibly held
  if ((await folderLock.inspect(blogID)).held) return later(blogID, RETRY_MS);

  let result;

  try {
    result = await sync(blogID, (folder) => buildSlice(blogID, folder));
  } catch (err) {
    if (isLocked(err)) return later(blogID, RETRY_MS);

    // The blog is gone or disabled: nothing to build. Blog.get rejects if
    // Redis is unavailable, so the alarm retries then.
    if (cannotSync(err)) {
      const blog = await Blog.get({ id: blogID });

      if (blog && blog.id && !blog.isDisabled) {
        log(blogID, "could not start, will retry", err.message);
        return later(blogID, RETRY_MS);
      }

      log(blogID, "dropped, the blog cannot be synced");
      return clear(blogID);
    }

    if (isRedisUnavailableError(err)) throw err;

    // Cancelled (a disconnect), or finishing the sync failed: look again
    log(blogID, "slice failed, will look again", err.message || err);
    return later(blogID, RETRY_MS);
  }

  if (result && result.remaining)
    await later(blogID, result.wanted ? YIELD_MS : 0);
}

// A transfer kept open because its client said more was coming
// (progress.endSyncing) is only looked at again when a slice starts. With the
// queue empty no slice would, so the alarm is set for when it goes idle, and
// run() ends it then (endIdleTransfer). Never rejects.
async function recheckTransfer(blogID, state) {
  try {
    const idleAt = (state.syncAt || Date.now()) + progress.IDLE_MS;
    await later(blogID, Math.max(1000, idleAt - Date.now() + 1000));
  } catch (err) {
    log(blogID, "could not set the transfer check", err.message || err);
  }
}

// The queue is empty: ends a transfer that has gone idle, or looks again
// when it will have. Never rejects.
async function endIdleTransfer(blogID) {
  try {
    const state = await progress.read(blogID);
    if (!state || state.phase !== "syncing") return;
    if (!(await progress.endSyncing(blogID, state)))
      await recheckTransfer(blogID, state);
  } catch (err) {
    log(blogID, "could not end the transfer", err.message || err);
  }
}

// Setting the alarm again while it is being handled keeps the new time, so
// the alarm survives the handler that set it
async function later(blogID, ms) {
  await alarms.set(blogID, Date.now() + ms);
}

// Makes sure some process builds what is queued for the blog soon: sets the
// alarm due now if anything is queued. Never rejects.
async function request(blogID) {
  try {
    if (await size(blogID)) await later(blogID, 0);
  } catch (err) {
    log(blogID, "could not set the alarm", err.message || err);
  }
}

// For the clients' test-only syncs-finished routes: whether anything is still
// queued for the blog. Setup doesn't run in tests, so nothing else polls
// there; this starts a poll to run the alarm if it is due.
async function pending(blogID) {
  if (!(await size(blogID))) return false;
  alarms.poll().catch((err) => log("Poll failed", err));
  return true;
}

module.exports = {
  add,
  queueUnlocked,
  next,
  remove,
  size,
  since,
  has,
  clear,
  buildSlice,
  run,
  request,
  pending,
  alarm: alarms,
  start: () => alarms.start(),
  stop: () => alarms.stop(),
  queueKey,
  sinceKey,
  incomingKey,
  CONCURRENCY,
  PROCESS_BUILDS,
  ALARM_CONCURRENCY,
  SLOT_CHECK_MS,
  SLICE_MS,
  SLICE_FILES,
  RETRY_MS,
  YIELD_MS,
};
