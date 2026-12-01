const crypto = require("crypto");
const client = require("models/client");
const clfdate = require("helper/clfdate");
const { isRedisUnavailableError } = require("helper/redisUnavailable");

// Alarms held in Redis that any process can claim: an alarm is set for a
// time, can be reset or cancelled, and fires in whichever of any number of
// processes claims it (at least once - see below). It replaces per-process
// in-memory timers, which had to be rebuilt at boot and only ran in one
// container.
//
//   const alarms = alarm("scheduled-entries", async (id) => {...});
//   await alarms.set(id, when);  // replaces any existing alarm for id
//   alarms.start();              // poll for due alarms every pollMs
//
// Each name is one sorted set, alarm:due:<name>: member = id, score = due time
// in ms, plus a hash alarm:claims:<name>: id -> token of the current claim.
// The kind comes first so no two names can ever share a key.
// There is no payload; the handler re-reads state when it fires.
//
// Delivery is at-least-once, so handlers must be idempotent. A poll claims
// due ids one at a time in a loop, handling each before it claims the next,
// up to batch ids. With the concurrency option above 1 (the default is 1),
// a loop that claims an id starts another loop, up to concurrency of them,
// so that many handlers run at once while that many ids are due and an idle
// poll still costs one claim. A claim moves the id's score to now + leaseMs
// and stores a fresh random token, so each id's lease starts when its
// handling begins.
// While the handler runs the lease is renewed every renewMs. If the handler
// throws, or the process dies, renewal stops and the id becomes due again
// once the lease runs out, to be retried by whichever process polls next.
// Completion, like renewal, only applies while the id still holds our token.
// set and cancel drop the token, so an alarm set again during handling (a
// post rescheduled while it was publishing) keeps its new time, and one
// cancelled during handling stays gone.
//
// set and cancel are a plain MULTI. Only claim, renew, complete and cancelIf
// use Lua, because each compares before it writes and Redis 6.2 can't do that
// natively.

// The three steps that compare before they write need to be atomic, and
// Redis 6.2 has no compare-and-set, so each is a short Lua script.
const CLAIM = `
local due = redis.call("ZRANGEBYSCORE", KEYS[1], "-inf", ARGV[1], "LIMIT", 0, 1)
if #due == 0 then return false end
redis.call("ZADD", KEYS[1], tonumber(ARGV[1]) + tonumber(ARGV[2]), due[1])
redis.call("HSET", KEYS[2], due[1], ARGV[3])
return due[1]`;

const RENEW = `
if redis.call("HGET", KEYS[2], ARGV[1]) == ARGV[2] then
  redis.call("ZADD", KEYS[1], ARGV[3], ARGV[1])
  return 1
end
return 0`;

const COMPLETE = `
if redis.call("HGET", KEYS[2], ARGV[1]) == ARGV[2] then
  redis.call("ZREM", KEYS[1], ARGV[1])
  redis.call("HDEL", KEYS[2], ARGV[1])
  return 1
end
return 0`;

// For cancelling only the alarm the caller set, not one set since
const CANCEL_IF = `
local score = redis.call("ZSCORE", KEYS[1], ARGV[1])
if score and tonumber(score) == tonumber(ARGV[2]) then
  redis.call("ZREM", KEYS[1], ARGV[1])
  redis.call("HDEL", KEYS[2], ARGV[1])
  return 1
end
return 0`;

function toMs(when) {
  const ms = when instanceof Date ? when.getTime() : when;
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    throw new TypeError("alarm: when must be a Date or a finite ms timestamp");
  }
  return ms;
}

function requireString(value, label) {
  if (typeof value !== "string" || !value) {
    throw new TypeError("alarm: " + label + " must be a non-empty string");
  }
  return value;
}

module.exports = function alarm(name, handler, options = {}) {
  requireString(name, "name");
  if (typeof handler !== "function") {
    throw new TypeError("alarm: handler must be a function");
  }

  const {
    pollMs = 5000,
    leaseMs = 60000,
    renewMs = Math.max(1, Math.floor(leaseMs / 3)),
    batch = 10,
    concurrency = 1,
    now = () => Date.now(),
  } = options;

  if (!Number.isInteger(leaseMs) || leaseMs < 2) {
    throw new TypeError("alarm: leaseMs must be an integer of at least 2");
  }
  for (const [label, value] of [
    ["pollMs", pollMs],
    ["renewMs", renewMs],
    ["batch", batch],
    ["concurrency", concurrency],
  ]) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new TypeError("alarm: " + label + " must be a positive number");
    }
  }
  if (!Number.isInteger(batch) || !Number.isInteger(concurrency)) {
    throw new TypeError("alarm: batch and concurrency must be integers");
  }
  if (renewMs >= leaseMs) {
    throw new TypeError("alarm: renewMs must be less than leaseMs");
  }

  const key = "alarm:due:" + name;
  const claimsKey = "alarm:claims:" + name;
  let timer = null;
  // The poll underway, { promise, resolve, reject, handled, error }, and the
  // claim loops it runs
  let inFlight = null;
  const loops = new Set();
  let stopping = false;

  function log(message, err) {
    console.log(clfdate(), "[alarm]", name, message, err ? err.message : "");
  }

  // queueSet and queueCancel add what set and cancel do to a MULTI the caller
  // owns and execs, so an alarm can change in the same transaction as other keys
  function queueSet(multi, id, when) {
    requireString(id, "id");
    return multi
      .zAdd(key, { score: toMs(when), value: id })
      .hDel(claimsKey, id);
  }

  function queueCancel(multi, id) {
    requireString(id, "id");
    return multi.zRem(key, id).hDel(claimsKey, id);
  }

  async function set(id, when) {
    await queueSet(client.multi(), id, when).exec();
  }

  async function cancel(id) {
    await queueCancel(client.multi(), id).exec();
  }

  // Cancels the alarm only if it is still due at `when`, the time it was set
  // for: the caller's own alarm, not one set again since. Resolves true if it
  // cancelled one.
  async function cancelIf(id, when) {
    requireString(id, "id");
    const cancelled = await client.eval(CANCEL_IF, {
      keys: [key, claimsKey],
      arguments: [id, String(toMs(when))],
    });
    return Number(cancelled) === 1;
  }

  async function when(id) {
    requireString(id, "id");
    const score = await client.zScore(key, id);
    return score === null || score === undefined ? null : Number(score);
  }

  // Runs the handler for a claimed id, renewing its lease until it settles
  async function handle(id, token) {
    let renewing = true;
    let renewal = null;

    const renew = setInterval(() => {
      if (!renewing || renewal) return;
      renewal = client
        .eval(RENEW, {
          keys: [key, claimsKey],
          arguments: [id, token, String(now() + leaseMs)],
        })
        .then((renewed) => {
          // Set again, cancelled or claimed elsewhere: no longer ours
          if (Number(renewed) !== 1) renewing = false;
        })
        .catch((err) => log("could not renew " + id + ":", err))
        .then(() => {
          renewal = null;
        });
    }, renewMs);
    renew.unref();

    try {
      await handler(id);
    } finally {
      renewing = false;
      clearInterval(renew);
      if (renewal) await renewal;
    }
  }

  // One claim loop of a poll: claims a due id, handles it, completes it and
  // claims again, until nothing is due or it has claimed batch ids
  async function work() {
    let handled = 0;

    for (let i = 0; i < batch && !stopping; i++) {
      const token = crypto.randomUUID();
      let id;
      // Real clock, not the now option: it measures how long the reply took
      const sentAt = Date.now();

      try {
        id = await client.eval(CLAIM, {
          keys: [key, claimsKey],
          arguments: [String(now()), String(leaseMs), token],
        });
      } catch (err) {
        log(
          isRedisUnavailableError(err) ? "Redis unavailable:" : "claim failed:",
          err
        );
        break;
      }

      if (!id) break;

      // stop() was called while the claim was in flight: start nothing new.
      // The lease runs out and the id is claimed again later.
      if (stopping) break;

      // More may be due: another loop claims it while this one handles id
      spawn();

      // The lease started when Redis ran the claim. If the reply took so long
      // that the first renewal could no longer land before it runs out, another
      // process may already own this id, so don't run it: the lease expires
      // and it is claimed again later.
      if (Date.now() - sentAt >= leaseMs - renewMs) {
        log("claim reply too late for " + id);
        continue;
      }

      try {
        await handle(id, token);
      } catch (err) {
        // Left in place: it becomes due again when the lease expires
        log("handler failed for " + id + ":", err);
        continue;
      }

      handled++;

      try {
        await client.eval(COMPLETE, {
          keys: [key, claimsKey],
          arguments: [id, token],
        });
      } catch (err) {
        // The handler ran, so it will run again after the lease
        log("could not clear " + id + ":", err);
      }
    }

    return handled;
  }

  // Starts another claim loop in the poll underway, if it has room for one.
  // The poll settles once its last loop has.
  function spawn() {
    if (!inFlight || stopping || loops.size >= concurrency) return;

    const current = inFlight;
    const loop = work()
      .then(
        (handled) => {
          current.handled += handled;
        },
        (err) => {
          current.error = current.error || err;
        }
      )
      .finally(() => {
        loops.delete(loop);
        if (loops.size) return;
        inFlight = null;
        if (current.error) current.reject(current.error);
        else current.resolve(current.handled);
      });

    loops.add(loop);
  }

  // Resolves to the number of ids handled successfully. Calls made while a
  // poll is running share that poll rather than starting another. With
  // concurrency above 1 they also start a claim loop if the poll has room for
  // one, so an id that falls due while the other loops are busy is handled.
  function poll() {
    if (!inFlight) {
      const created = { handled: 0, error: null };
      created.promise = new Promise((resolve, reject) => {
        created.resolve = resolve;
        created.reject = reject;
      });
      inFlight = created;
    }

    const current = inFlight;
    spawn();

    // Stopping, so no loop started: nothing to wait for
    if (!loops.size && inFlight === current) {
      inFlight = null;
      current.resolve(0);
    }

    return current.promise;
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      poll().catch((err) => log("poll failed:", err));
    }, pollMs);
    timer.unref();
  }

  // Waits for every handler underway, but claims nothing more
  async function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    if (!inFlight) return;
    stopping = true;
    try {
      await inFlight.promise.catch(() => {});
    } finally {
      stopping = false;
    }
  }

  return {
    set,
    cancel,
    queueSet,
    queueCancel,
    cancelIf,
    when,
    start,
    stop,
    poll,
  };
};
