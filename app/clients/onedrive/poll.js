const redis = require("../../models/client");
const Blog = require("../../models/blog");
const lock = require("../../helper/lock");
const clfdate = require("../../helper/clfdate");
const health = require("../health");
const database = require("./database");
const subscriptions = require("./subscriptions");
const Graph = require("./util/graph");
const throttle = require("./util/throttle");
const { issueFromAccount } = require("./util/classifyError");

// Microsoft refuses change notifications to accounts it has moved to its new
// storage (subscriptions.js), so one process asks OneDrive what changed for
// each site without a live subscription, in rounds. Asking with the stored
// delta link costs one request, which lists nothing when nothing changed;
// a site whose delta lists anything gets a sync, which applies the changes
// and moves the delta link on.
//
// Microsoft publishes no limits for personal accounts and warns that polling
// fast gets an app throttled, so the gap between rounds adapts. It starts at
// START_MS. Each SPEED_UP_AFTER_MS without throttling takes STEP_MS off it,
// down to MIN_MS. A round in which Graph throttles a poll doubles it, up to
// MAX_MS, and the next round waits out the longest Retry-After (when the
// throttling looks app-wide, see appThrottled). For a day after that the gap
// stays above the one that was throttled.

const START_MS = 15 * 1000;
const MIN_MS = 5 * 1000;
const MAX_MS = 5 * 60 * 1000;
const STEP_MS = 1000;
const SPEED_UP_AFTER_MS = 10 * 60 * 1000;
const REMEMBER_THROTTLE_MS = 24 * 60 * 60 * 1000;

// Sites polled at once in a round
const CONCURRENCY = 8;

// A site whose poll fails for another reason is logged, and synced (which
// stores an error the person must act on), at most this often
const ERROR_EVERY_MS = 60 * 60 * 1000;

// A sync that fails leaves the delta link where it was, so the next poll
// lists the same changes. The site's next sync waits FAILED_SYNC_MS, doubling
// with each failure in a row, up to ERROR_EVERY_MS.
const FAILED_SYNC_MS = 30 * 1000;

// The gap and its history, kept across deploys and handovers
const STATE_KEY = "clients:onedrive:poll";

const log = (...args) => console.log(clfdate(), "OneDrive poll:", ...args);

function number(value, fallback) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

async function loadState() {
  const row = (await redis.hGetAll(STATE_KEY)) || {};
  // A fresh start waits SPEED_UP_AFTER_MS before speeding up
  if (!row.interval) row.changed_at = String(Date.now());
  return {
    interval: Math.min(
      MAX_MS,
      Math.max(MIN_MS, number(row.interval, START_MS))
    ),
    changedAt: number(row.changed_at, 0),
    throttledAt: number(row.throttled_at, 0),
    throttledInterval: number(row.throttled_interval, 0),
  };
}

async function saveState(state) {
  await redis.hSet(STATE_KEY, {
    interval: String(state.interval),
    changed_at: String(state.changedAt),
    throttled_at: String(state.throttledAt),
    throttled_interval: String(state.throttledInterval),
  });
}

// The next state after a round. Pure, for specs.
function adjust(state, { throttled }, now) {
  if (throttled) {
    return {
      interval: Math.min(MAX_MS, state.interval * 2),
      changedAt: now,
      throttledAt: now,
      throttledInterval: state.interval,
    };
  }

  if (now - state.changedAt < SPEED_UP_AFTER_MS) return state;

  const remembered = now - state.throttledAt < REMEMBER_THROTTLE_MS;
  const floor = remembered
    ? Math.max(MIN_MS, state.throttledInterval + STEP_MS)
    : MIN_MS;
  const interval = Math.max(floor, state.interval - STEP_MS);

  if (interval >= state.interval) return state;

  return { ...state, interval, changedAt: now };
}

// Graph throttles per person and per app. One account throttled is that
// person's limit, and its pause (util/throttle.js) holds back only that
// account. Two or more in a round, or every site polled, points at the app's
// limit (every personal account is in the same tenant), which slows every
// poll. Pure, for specs.
function appThrottled(result) {
  const accounts = result.throttled.size;
  return accounts >= 2 || (accounts > 0 && accounts >= result.polled);
}

// Whether a site's delta page lists a change
function listsChanges(page) {
  return (
    !!page &&
    ((Array.isArray(page.value) && page.value.length > 0) ||
      !!page["@odata.nextLink"])
  );
}

// Signed out or the folder gone: polling can't help until the person acts.
// A full OneDrive still syncs from OneDrive.
function needsPerson(account) {
  const issue = issueFromAccount(account);
  return !!issue && issue.code !== health.CODES.QUOTA_EXCEEDED;
}

// Runs fn over items, at most limit at once
async function eachLimit(items, limit, fn) {
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) await fn(items[next++]);
    }
  );
  await Promise.all(workers);
}

// One poller per process that holds the lease. sync(blogID) is how a site
// whose OneDrive changed is synced (followUps.run).
function Poller({ sync }) {
  // Sites whose sync this poller started and which haven't finished, so a
  // change isn't reported again while its sync runs
  const syncing = new Set();
  // blogID -> when an error for it was last logged
  const errorLogged = new Map();
  // blogID -> { link, failures, until }: the delta link its last sync
  // started from, how many syncs in a row left it there, and when the next
  // may start
  const attempts = new Map();

  // Whether a sync from link may start now. A sync that moved the link on
  // succeeded; one that left it failed and holds the next one back.
  function maySync(blogID, link) {
    const tried = attempts.get(blogID);
    if (!tried || tried.link !== link) return true;
    return Date.now() >= tried.until;
  }

  function noteSync(blogID, link) {
    const tried = attempts.get(blogID);
    const failures = tried && tried.link === link ? tried.failures + 1 : 0;
    const wait = failures
      ? Math.min(ERROR_EVERY_MS, FAILED_SYNC_MS * 2 ** (failures - 1))
      : 0;
    if (failures)
      log("Sync left changes behind, next in " + wait / 1000 + "s", blogID);
    attempts.set(blogID, { link, failures, until: Date.now() + wait });
  }

  // Not awaited by the round: a sync can take minutes
  async function runSync(blogID) {
    try {
      await sync(blogID);
    } catch (err) {
      console.error(clfdate(), "OneDrive poll: Sync error", blogID, err);
    } finally {
      syncing.delete(blogID);
    }
  }

  function startSync(blogID, link) {
    if (syncing.has(blogID)) return;
    noteSync(blogID, link);
    syncing.add(blogID);
    runSync(blogID);
  }

  // Polls one site. Records a throttle on result.
  async function check(blogID, result, live, signal) {
    if (syncing.has(blogID)) return;

    const account = await database.get(blogID);
    if (!account) {
      await database.removeBlog(blogID);
      return;
    }

    const blog = await Blog.get({ id: blogID });
    if (!blog || blog.client !== "onedrive") {
      await database.removeBlog(blogID);
      return;
    }

    if (blog.isDisabled) return;
    if (!account.account_id || !account.folder_id || !account.delta_link)
      return;
    if (account.transfer_pending || needsPerson(account)) return;

    // Notifications cover it
    if (!live.has(account.account_id)) {
      live.set(account.account_id, subscriptions.live(account.account_id));
    }
    if (await live.get(account.account_id)) return;

    if (!maySync(blogID, account.delta_link)) return;

    if ((await throttle.pausedFor(account.account_id)) > 0) return;

    result.polled++;

    let page;
    try {
      const graph = await Graph(blogID, { signal });
      page = await graph.request("GET", account.delta_link, { retry: false });
    } catch (err) {
      if (signal.aborted) return;

      // Paused by a throttle elsewhere since the check above
      if (err.code === "throttledByBlot") return;

      if (throttle.isThrottle(err)) {
        result.throttled.add(account.account_id);
        result.pause = Math.max(result.pause, throttle.pauseMs(err));
        return;
      }

      // The delta link expired: the sync starts the delta again
      if (err.status === 410) {
        result.changed++;
        startSync(blogID, account.delta_link);
        return;
      }

      const last = errorLogged.get(blogID) || 0;
      if (Date.now() - last < ERROR_EVERY_MS) return;
      errorLogged.set(blogID, Date.now());
      console.error(clfdate(), "OneDrive poll: Error", blogID, err.message);

      // The sync stores an error the person must act on (signed out, the
      // folder deleted), after which the site isn't polled
      if (err.status >= 400 && err.status < 500)
        startSync(blogID, account.delta_link);
      return;
    }

    errorLogged.delete(blogID);

    if (listsChanges(page)) {
      result.changed++;
      log("OneDrive changed, syncing", blogID);
      startSync(blogID, account.delta_link);
    }
  }

  // Polls every site once. Never rejects for one site's failure.
  async function round(signal) {
    const result = {
      polled: 0,
      changed: 0,
      // Accounts whose poll was throttled
      throttled: new Set(),
      pause: 0,
    };
    const blogIDs = await database.listAllBlogs();
    // accountID -> promise of whether it has a live subscription
    const live = new Map();

    await eachLimit(blogIDs, CONCURRENCY, async (blogID) => {
      if (signal.aborted) return;
      try {
        await check(blogID, result, live, signal);
      } catch (err) {
        if (!signal.aborted)
          console.error(clfdate(), "OneDrive poll: Error", blogID, err);
      }
    });

    return result;
  }

  function sleep(ms, signal) {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      }
    });
  }

  // Polls in rounds until signal aborts
  async function run(signal) {
    let state = await loadState();
    log("Polling every " + state.interval / 1000 + "s");

    while (!signal.aborted) {
      const started = Date.now();
      let result = { polled: 0, throttled: new Set(), pause: 0 };

      try {
        result = await round(signal);
      } catch (err) {
        console.error(clfdate(), "OneDrive poll: Round failed", err);
      }

      if (signal.aborted) break;

      const throttled = appThrottled(result);
      const next = adjust(state, { throttled }, Date.now());
      if (next !== state) {
        if (throttled) {
          log(
            "Throttled by Microsoft, waiting " +
              Math.ceil(result.pause / 1000) +
              "s and polling every " +
              next.interval / 1000 +
              "s"
          );
        } else {
          log("Polling every " + next.interval / 1000 + "s");
        }
        state = next;
        await saveState(state).catch((err) =>
          console.error(clfdate(), "OneDrive poll: Couldn't save state", err)
        );
      }

      const elapsed = Date.now() - started;
      await sleep(
        Math.max(state.interval - elapsed, throttled ? result.pause : 0, 1000),
        signal
      );
    }
  }

  return { run, round, check };
}

// Starts polling in whichever process holds the lease; the others take over
// if it dies. Returns the lease, whose stop() ends it.
function start({ sync = (blogID) => require("./followUps").run(blogID) } = {}) {
  const poller = Poller({ sync });
  return lock.lease("onedrive-poll", (signal) => poller.run(signal));
}

module.exports = start;
module.exports.Poller = Poller;
module.exports.adjust = adjust;
module.exports.listsChanges = listsChanges;
module.exports.appThrottled = appThrottled;
module.exports.loadState = loadState;
module.exports.STATE_KEY = STATE_KEY;
module.exports.START_MS = START_MS;
module.exports.MIN_MS = MIN_MS;
module.exports.MAX_MS = MAX_MS;
module.exports.STEP_MS = STEP_MS;
module.exports.SPEED_UP_AFTER_MS = SPEED_UP_AFTER_MS;
module.exports.REMEMBER_THROTTLE_MS = REMEMBER_THROTTLE_MS;
