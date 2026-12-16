const client = require("../models/client");
const { randomUUID } = require("crypto");
const clfdate = require("../helper/clfdate");
const servesOnly = require("../helper/servesOnly");

// A per-blog mutex held in Redis so that it works across processes and hosts
// without a shared disk. The value is a random token so that a holder whose
// key expired can never release or extend a lock now owned by someone else.
// The token ends in ":<acquired at, ms>" so heldSince() can tell how long a
// lock has been held without a second key: the scripts below only ever
// compare the whole value for equality, so the suffix changes nothing for
// them, and it lives and dies with the lock.
// While held, a heartbeat re-extends the TTL; if the process dies the key
// simply expires.

const ACQUIRE = `
if redis.call("SET", KEYS[1], ARGV[1], "NX", "PX", ARGV[2]) then return 1 end
return 0`;

const EXTEND = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], ARGV[2])
end
return 0`;

const RELEASE = `
if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) end
return 0`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Logged when a heartbeat tick is this late (either the timer itself fired
// late - an event-loop-side delay - or the Redis round trip took this long -
// a Redis/network-side delay). Investigating green container crashes: the
// event-loop lag monitor (helper/eventLoopMonitor) and Redis's own SLOWLOG
// showed nothing near the lock TTL at crash time, so this instruments the
// one remaining unmeasured hop to tell the two apart next time.
const HEARTBEAT_LOG_THRESHOLD_MS = 500;

// The heartbeat timing above showed the stall is neither the event loop
// (tickDelay=0) nor Redis itself (SLOWLOG empty, other containers fine): the
// EXTEND sat somewhere on the shared client's connection. So while a
// heartbeat is still outstanding past the threshold, ask Redis - over a
// separate connection that can't be queued behind the shared one - what it
// sees on the shared connection right now. A fast probe PING with the shared
// connection idle and empty server-side means the commands never left this
// process (client-side queue); a large omem/oll means replies are backed up
// on the way back; a slow probe PING too means the network path to Redis.
const PROBE_TIMEOUT_MS = 5000;
const PROBE_MIN_INTERVAL_MS = 1000;

let probeClient;
let sharedClientID;
let probeInFlight = null;
let lastProbeAt = 0;

function setupProbe() {
  if (probeClient) return;
  probeClient = require("../models/redis").createLibraryClient("lock-probe");
  const fetchID = () =>
    client
      .clientId()
      .then((id) => (sharedClientID = id))
      .catch(() => {});
  // The ID changes whenever the shared client reconnects.
  client.on("ready", fetchID);
  if (client.isReady) fetchID();
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("timed out")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function runProbe() {
  const result = { sharedClientID };
  const pingStartedAt = Date.now();
  try {
    await withTimeout(probeClient.ping(), PROBE_TIMEOUT_MS);
    result.probePing = `${Date.now() - pingStartedAt}ms`;
  } catch (e) {
    result.probePing = `error after ${Date.now() - pingStartedAt}ms: ${e.message}`;
    return result;
  }
  if (!sharedClientID) return result;
  try {
    const line = await withTimeout(
      probeClient.sendCommand(["CLIENT", "LIST", "ID", String(sharedClientID)]),
      PROBE_TIMEOUT_MS
    );
    const fields = {};
    String(line)
      .trim()
      .split(" ")
      .forEach((pair) => {
        const i = pair.indexOf("=");
        if (i > 0) fields[pair.slice(0, i)] = pair.slice(i + 1);
      });
    [
      "age",
      "idle",
      "flags",
      "qbuf",
      "qbuf-free",
      "omem",
      "oll",
      "obl",
      "tot-mem",
      "cmd",
    ].forEach((k) => {
      if (k in fields) result[k] = fields[k];
    });
    if (!Object.keys(fields).length) result.clientList = "not found";
  } catch (e) {
    result.clientList = `error: ${e.message}`;
  }
  return result;
}

// Many locks stall together, so share one probe between them rather than
// firing one per held lock.
function probe(lockKey, pendingForMs) {
  if (probeInFlight || Date.now() - lastProbeAt < PROBE_MIN_INTERVAL_MS) return;
  lastProbeAt = Date.now();
  probeInFlight = runProbe()
    .then((result) => {
      console.log(
        clfdate(),
        "[LOCK] stall probe",
        lockKey,
        `pendingFor=${pendingForMs}ms`,
        Object.keys(result)
          .map((k) => `${k}=${result[k]}`)
          .join(" ")
      );
    })
    .catch(() => {})
    .finally(() => {
      probeInFlight = null;
    });
}

// Locks this process currently holds, so a graceful shutdown (helper/drain.js) can
// wait for them and release them.
const held = new Set();

// Cleared by drain so a sync can't start once shutdown has begun: we would
// either have to wait for it or kill it part way through.
let acquiring = true;

function drainError(lockKey) {
  const err = new Error("Shutting down, not taking lock: " + lockKey);
  err.code = "ELOCKED";
  return err;
}

function key(blogID) {
  return "blog:" + blogID + ":folder-lock";
}

// Set by seize() (./seize.js) to the reason the blog's lock is wanted, e.g.
// "disconnect", while it waits for the holder to stop. The holder's
// heartbeat reads it and calls onCancel(reason), and nothing else may take
// the lock while it is set.
function cancelKey(blogID) {
  return key(blogID) + ":cancel";
}

// Left by forceRelease() for a while after it takes a lock from a holder
// that didn't stop in time. A holder which later finds its lock gone while
// this or the cancel key is set was seized, not compromised.
function seizedKey(blogID) {
  return key(blogID) + ":seized";
}

const SEIZED_TTL_MS = 10 * 60 * 1000;

// Set for a short while by anything that finds the lock held and will try
// again: a take() whose first attempt failed, and a webhook which left a
// follow-up sync (clients/util/followUpSync.js). The build queue's slices
// (./buildQueue.js) read it between builds and give the lock up early, so a
// new change isn't stuck behind a backlog of builds.
function wantedKey(blogID) {
  return "blog:" + blogID + ":lock:wanted";
}

const WANTED_TTL_MS = 30 * 1000;

// Never rejects: the marker only makes a slice end sooner
async function want(blogID) {
  try {
    await client.set(wantedKey(blogID), "1", { PX: WANTED_TTL_MS });
  } catch (err) {
    console.log(clfdate(), "[LOCK] could not mark as wanted", blogID, err);
  }
}

async function isWanted(blogID) {
  return (await client.exists(wantedKey(blogID))) > 0;
}

async function clearWanted(blogID) {
  await client.del(wantedKey(blogID));
}

function cancelledError(lockKey, reason) {
  const err = new Error("Lock is wanted for " + reason + ": " + lockKey);
  err.code = "ELOCKED";
  err.reason = reason;
  return err;
}

// Resolves to { release, token } or rejects with code ELOCKED once retries
// are exhausted. onCompromised(err) fires at most once if the heartbeat finds
// the lock is no longer ours (expired, or Redis unreachable for a full TTL).
// onCancel(reason) fires at most once if the heartbeat finds seize() wants
// the lock; the holder should then stop and release it. While seize() wants
// it, the lock can't be taken, except by seize itself (ignoreCancel).
async function lock(blogID, options = {}) {
  const {
    ttl = 10 * 1000,
    heartbeat = 3 * 1000,
    retries = 0,
    minTimeout = 750,
    onCompromised = () => {},
    onCancel = () => {},
    ignoreCancel = false,
  } = options;

  const lockKey = key(blogID);
  const cancelLockKey = cancelKey(blogID);
  const token = randomUUID() + ":" + Date.now();

  // node-a in a unit only serves (helper/servesOnly, #2990), so a build that
  // blocks or crashes can't hold up published sites. Whatever wants a folder
  // lock there is a path that should have gone to node-b: refuse it, and log
  // the stack so it can be found and moved.
  if (servesOnly()) {
    const err = new Error(
      "Not taking a folder lock in a serving-only process: " + lockKey
    );
    err.code = "ESERVESONLY";
    console.error(
      clfdate(),
      "[LOCK] refused in a serving-only process",
      blogID,
      err.stack
    );
    throw err;
  }

  setupProbe();

  let acquired = false;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await sleep(minTimeout * Math.pow(2, attempt - 1));
    if (!acquiring) throw drainError(lockKey);
    acquired = await client.eval(ACQUIRE, {
      keys: [lockKey],
      arguments: [token, String(ttl)],
    });
    if (acquired) break;
    // Someone holds it: ask them to let go soon, if they are a build slice
    if (attempt === 0 && retries > 0) await want(blogID);
  }

  if (!acquired) {
    const err = new Error("Lock is held: " + lockKey);
    err.code = "ELOCKED";
    throw err;
  }

  let released = false;
  let compromised = false;
  let cancelled = false;
  let lastExtended = Date.now();
  let lastTickAt = lastExtended;
  // At most one EXTEND is ever outstanding: a tick that finds the previous
  // one still unanswered does nothing, so a slow Redis can't stack requests
  // on the shared connection or have an old reply race a newer one.
  let inFlight = false;

  function compromise(err) {
    if (released || compromised) return;
    compromised = true;
    held.delete(handle);
    clearInterval(timer);
    err.code = "ECOMPROMISED";
    onCompromised(err);
  }

  const timer = setInterval(async () => {
    if (released || compromised) return;
    const tickAt = Date.now();
    const tickDelayMs = tickAt - lastTickAt - heartbeat;
    lastTickAt = tickAt;
    if (inFlight) {
      // The pending EXTEND may never answer; the lock still can't outlive
      // its TTL, so give up once that has elapsed.
      if (tickAt - lastExtended >= ttl) {
        compromise(new Error("Lock heartbeat stalled: " + lockKey));
      }
      return;
    }
    inFlight = true;
    let err;
    // Redis starts the new TTL when it runs the script, so measure from
    // before the round trip; a delayed reply must not lengthen our lease.
    const attemptedAt = tickAt;

    const stallTimer = setTimeout(
      () => probe(lockKey, Date.now() - attemptedAt),
      HEARTBEAT_LOG_THRESHOLD_MS
    );
    stallTimer.unref();

    try {
      const ok = await client
        .eval(EXTEND, {
          keys: [lockKey],
          arguments: [token, String(ttl)],
        })
        .finally(() => clearTimeout(stallTimer));
      const roundTripMs = Date.now() - attemptedAt;
      if (
        tickDelayMs >= HEARTBEAT_LOG_THRESHOLD_MS ||
        roundTripMs >= HEARTBEAT_LOG_THRESHOLD_MS
      ) {
        console.log(
          clfdate(),
          "[LOCK] slow heartbeat",
          lockKey,
          `tickDelay=${tickDelayMs}ms`,
          `roundTrip=${roundTripMs}ms`
        );
      }
      if (ok) {
        lastExtended = attemptedAt;
        if (!cancelled && !ignoreCancel) {
          let reason = null;
          try {
            reason = await client.get(cancelLockKey);
          } catch (e) {
            // Read again on the next tick
          }
          if (reason && !released && !compromised) {
            cancelled = true;
            onCancel(reason);
          }
        }
        return;
      }
      err = new Error("Lock was lost: " + lockKey);
    } catch (e) {
      const roundTripMs = Date.now() - attemptedAt;
      console.error(
        clfdate(),
        "[LOCK] heartbeat error",
        lockKey,
        `tickDelay=${tickDelayMs}ms`,
        `roundTrip=${roundTripMs}ms`,
        e.message
      );
      // Redis hiccup: only give up once the TTL has really elapsed, since
      // until then nobody else can have taken the lock.
      if (Date.now() - lastExtended < ttl) return;
      err = e;
    } finally {
      inFlight = false;
    }
    compromise(err);
  }, heartbeat);
  timer.unref();

  const handle = {
    token,
    release() {
      if (!releasing) releasing = doRelease();
      return releasing;
    },
  };

  let releasing = null;

  // The handle stays in held until Redis has answered, so drain waits for a
  // release that is still in flight rather than exiting before it lands.
  async function doRelease() {
    released = true;
    clearInterval(timer);
    try {
      const deleted = await client.eval(RELEASE, {
        keys: [lockKey],
        arguments: [token],
      });
      if (!deleted && !compromised) {
        compromised = true;
        const err = new Error("Lock was lost before release: " + lockKey);
        err.code = "ECOMPROMISED";
        onCompromised(err);
        throw err;
      }
    } finally {
      held.delete(handle);
    }
  }

  // Drain began while we were acquiring: give it straight back
  if (!acquiring) {
    await handle.release().catch(() => {});
    throw drainError(lockKey);
  }

  // seize() wants the lock and is waiting for it: give it straight back, so
  // a new sync can't slip in between the old holder and seize
  if (!ignoreCancel) {
    let reason = null;
    try {
      reason = await client.get(cancelLockKey);
    } catch (e) {
      // Redis trouble: the heartbeat will read the key again
    }
    if (reason) {
      await handle.release().catch(() => {});
      throw cancelledError(lockKey, reason);
    }
  }

  held.add(handle);
  return handle;
}

// Reports who holds a lock and for how long it will live, for diagnostics.
async function inspect(blogID) {
  const lockKey = key(blogID);
  const [holder, ttlMs] = await Promise.all([
    client.get(lockKey),
    client.pTTL(lockKey),
  ]);
  return { lockKey, held: holder !== null, holder, ttlMs };
}

// When the current holder acquired the lock (ms since epoch), or null if it
// isn't held or the value predates the timestamp suffix. The heartbeat keeps
// extending the TTL for as long as the holder's process is alive, so a lock
// that has been held for a long time means a sync hung inside a live process
// (a crashed process's lock expires within seconds).
async function heldSince(blogID) {
  const holder = await client.get(key(blogID));
  const match = typeof holder === "string" && /^[^:]+:(\d{10,})$/.exec(holder);
  return match ? Number(match[1]) : null;
}

// Whether the lock's holder should consider itself seized rather than
// compromised: seize() wants the lock, or took it by force a while ago.
// Resolves to false on Redis trouble, so a real loss still counts as one.
async function wasSeized(blogID) {
  try {
    const [reason, seized] = await client.mGet([
      cancelKey(blogID),
      seizedKey(blogID),
    ]);
    return Boolean(reason || seized);
  } catch (e) {
    return false;
  }
}

// For seize(): marks the lock seized, then deletes it whoever holds it. The
// holder's next heartbeat finds it gone and, seeing the marker, stops
// quietly rather than logging a lost lock (see hold.js).
async function forceRelease(blogID) {
  await client
    .multi()
    .set(seizedKey(blogID), "1", { PX: SEIZED_TTL_MS })
    .del(key(blogID))
    .exec();
}

function heldCount() {
  return held.size;
}

// Called by drain just before exit so other containers needn't wait for the
// TTL. An in-flight sync whose lock we release will be killed by the exit
// straight after anyway.
function stopAcquiring() {
  acquiring = false;
}

function resumeAcquiring() {
  acquiring = true;
}

function releaseAll() {
  return Promise.allSettled([...held].map((h) => h.release()));
}

module.exports = {
  lock,
  inspect,
  heldSince,
  key,
  cancelKey,
  seizedKey,
  wasSeized,
  forceRelease,
  wantedKey,
  want,
  isWanted,
  clearWanted,
  WANTED_TTL_MS,
  heldCount,
  releaseAll,
  stopAcquiring,
  resumeAcquiring,
};
