const client = require("../../models/client");

// Wrong passwords on the log-in form, counted per account in Redis so the
// count is shared by every process and unit. Per-address limits don't stop
// guesses spread over thousands of addresses, as on 19 Dec 2026, when one
// account was tried from 4,678 of them. Ten tries every fifteen minutes is
// plenty for a person; the daily cap stops slow guessing over weeks. Once
// an account is over either limit its password is not checked at all, so
// the guesses cost no bcrypt work, and the page points to the reset link,
// which still works for the account's owner.
const WINDOWS = [
  { name: "short", ms: 15 * 60 * 1000, limit: 10 },
  { name: "day", ms: 24 * 60 * 60 * 1000, limit: 30 },
];

function key(window, uid) {
  return "rate-limit:log-in-password:" + window.name + ":" + uid;
}

// Resolves true when the account has had too many wrong passwords
async function isLimited(uid) {
  const counts = await client.mGet(WINDOWS.map((window) => key(window, uid)));

  return WINDOWS.some((window, i) => parseInt(counts[i], 10) >= window.limit);
}

// Counts one wrong password. Each window starts at the first wrong password
// and lasts its full length.
async function recordFailure(uid) {
  const multi = client.multi();

  for (const window of WINDOWS) {
    multi.set(key(window, uid), "0", { PX: window.ms, NX: true });
    multi.incr(key(window, uid));
  }

  await multi.exec();
}

module.exports = { isLimited, recordFailure, WINDOWS, key };
