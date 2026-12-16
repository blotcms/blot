// Whether the service is up, from the checks on the status page
// (status.blot.im) at updown.io, which the public footer's script asks for
// (partials/footer.html). The proxy passes /service-status straight to Node
// (proxy/config/blot-site.conf), since its cache would keep one answer until
// the next purge, so this process keeps the answer for a minute instead:
// updown hears from each process at most once a minute, however many
// visitors ask.
//
// Answers { status: "ok" } or { status: "down" }, or { status: "unknown" }
// without an API key (BLOT_UPDOWN_API_KEY, read-only) or when updown can't
// be reached, in which case the footer keeps what the page says.
//
// It also answers when the backups last finished, for the tiles on the
// hosting guide (views/how/configure/hosting.html): backups, as ISO times
// or null, of the hourly database backup, its daily offsite copy and the
// daily offsite copy of the folders, as the Redis host's scripts record
// them for check-redis-host.js. Times only: never sizes or counts.
const config = require("../config");
const {
  parseBackup,
  parseStorageOffsite,
  BACKUP_KEY,
  OFFSITE_KEY,
  STORAGE_OFFSITE_KEY,
} = require("../scheduler/check-redis-host");

const API = "https://updown.io/api";
const STATUS_PAGE_HOST = "status.blot.im";
const FRESH = 60 * 1000;
// After this long without a fresh answer the last one is too old to show
const STALE = 10 * 60 * 1000;
// The checks on the status page change rarely
const CHECKS_FRESH = 60 * 60 * 1000;
const TIMEOUT = 5000;

let answer = null; // { status, at }
let pending = null;
// When updown was last asked, answered or not, so a failing updown is
// asked at most once a minute too
let askedAt = 0;
let statusPageChecks = null; // { tokens, at }
let backupTimes = null; // { value, at }

async function get(path) {
  const res = await fetch(API + path, {
    headers: { "X-API-KEY": config.updown.key },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!res.ok) {
    const err = new Error(`updown ${path}: ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// The tokens of the checks on the status page, or null for every enabled
// check when there's no such page or the key can't read status pages
async function tokens() {
  if (statusPageChecks && Date.now() - statusPageChecks.at < CHECKS_FRESH)
    return statusPageChecks.tokens;

  let found = null;
  try {
    const pages = await get("/status_pages");
    const page = pages.find((page) =>
      [page.url, page.custom_domain]
        .filter(Boolean)
        .some((url) => url.includes(STATUS_PAGE_HOST))
    );
    if (page && page.checks && page.checks.length) found = page.checks;
  } catch (err) {
    if (err.status !== 401 && err.status !== 403) throw err;
  }

  statusPageChecks = { tokens: found, at: Date.now() };
  return found;
}

async function fetchStatus() {
  const [checks, onPage] = await Promise.all([get("/checks"), tokens()]);
  const watched = checks.filter((check) =>
    onPage ? onPage.includes(check.token) : check.enabled
  );
  if (!watched.length) return "unknown";
  return watched.some((check) => check.down) ? "down" : "ok";
}

// Asks updown again, keeping the last answer if it can't be reached
async function refresh() {
  try {
    answer = { status: await fetchStatus(), at: Date.now() };
  } catch (err) {
    console.error("Service status:", err.message);
  } finally {
    pending = null;
  }
}

async function status() {
  if (!config.updown.key) return "unknown";

  const now = Date.now();
  if (answer && now - answer.at < FRESH) return answer.status;

  if (!pending && now - askedAt >= FRESH) {
    askedAt = now;
    pending = refresh();
  }

  if (pending) await pending;

  if (answer && Date.now() - answer.at < STALE) return answer.status;
  return "unknown";
}

const iso = (parsed) => (parsed ? new Date(parsed.time).toISOString() : null);

// When each backup last finished, read again at most once a minute.
// sendCommand keeps these off the client-side cache, since the Redis host
// writes them from another client
async function backups() {
  if (backupTimes && Date.now() - backupTimes.at < FRESH)
    return backupTimes.value;

  try {
    const client = require("../models/client");
    const [database, offsite, folders] = await client.sendCommand([
      "MGET",
      BACKUP_KEY,
      OFFSITE_KEY,
      STORAGE_OFFSITE_KEY,
    ]);
    backupTimes = {
      value: {
        database: iso(parseBackup(database)),
        offsite: iso(parseBackup(offsite)),
        folders: iso(parseStorageOffsite(folders)),
      },
      at: Date.now(),
    };
  } catch (err) {
    console.error("Service status backups:", err.message);
    if (!backupTimes) return null;
  }
  return backupTimes.value;
}

module.exports = async function (req, res, next) {
  // Only this spelling: the proxy bypasses its cache for /service-status
  // alone, and Express would otherwise answer /service-status/ and
  // /Service-Status too, which the proxy caches
  if (req.path !== "/service-status") return next();

  try {
    const [value, times] = await Promise.all([status(), backups()]);
    res.set("Cache-Control", "public, max-age=60");
    res.json({ status: value, backups: times });
  } catch (err) {
    next(err);
  }
};
