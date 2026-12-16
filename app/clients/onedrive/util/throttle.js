const redis = require("../../../models/client");

// Graph throttles with 429, or 503 with Retry-After, and wants every request
// for the account held back until Retry-After has passed: an app that keeps
// sending is blocked. A pause is kept per Microsoft account in Redis, so the
// poller, syncs and writes in every process honour it.

// When Graph throttles without a Retry-After
const DEFAULT_PAUSE_MS = 30 * 1000;
// A Retry-After longer than this is held to it, so a bad header can't stop a
// site syncing for days
const MAX_PAUSE_MS = 60 * 60 * 1000;

function pauseKey(accountID) {
  return "clients:onedrive:account:" + accountID + ":throttled";
}

// Accounts Microsoft has moved to its new storage refuse subscriptions on the
// app folder with this 503 (OneDrive/onedrive-api-docs#1866). Retrying
// doesn't help, so it is not throttling.
function isContentMigrated(err) {
  return (
    !!err &&
    (err.code === "itemDisabledDueToUserContentMigration" ||
      /user content migrated/i.test(err.graphMessage || ""))
  );
}

function isThrottle(err) {
  if (!err || isContentMigrated(err)) return false;
  if (err.status === 429) return true;
  // Without Retry-After a 503 is an outage, retried with backoff instead
  return err.status === 503 && typeof err.retryAfter === "number";
}

// How long Graph asked us to wait, in ms
function pauseMs(err) {
  const seconds = err && err.retryAfter;
  if (typeof seconds !== "number" || !(seconds >= 0)) return DEFAULT_PAUSE_MS;
  return Math.min(MAX_PAUSE_MS, Math.ceil(seconds * 1000));
}

// Holds back the account's requests for the pause err asks for. Keeps a
// longer pause already set.
async function record(accountID, err) {
  if (!accountID) return 0;
  const ms = pauseMs(err);
  if (ms <= 0) return 0;
  const remaining = await pausedFor(accountID);
  if (remaining < ms) await redis.set(pauseKey(accountID), "1", { PX: ms });
  return Math.max(ms, remaining);
}

// ms until the account may send again, 0 if it isn't paused
async function pausedFor(accountID) {
  if (!accountID) return 0;
  const ttl = await redis.pTTL(pauseKey(accountID));
  return ttl > 0 ? ttl : 0;
}

module.exports = {
  isThrottle,
  isContentMigrated,
  pauseMs,
  record,
  pausedFor,
  DEFAULT_PAUSE_MS,
  MAX_PAUSE_MS,
};
