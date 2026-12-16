// Reminds the admin before the production host's EC2 reserved instance runs
// out, so it can be renewed before the instance falls back to on-demand
// pricing. The expiry is hard-coded: when you buy the next reservation, update
// EXPIRES and the description below.
//
// One email when 30 days are left, one at 7 and one at 1. A threshold whose
// day was missed (a failed send, a deploy during the run) is sent on the next
// daily run, and only the most urgent one is sent.
const client = require("../models/client");

const DAY = 24 * 60 * 60 * 1000;

// 3-year standard reserved instance for one m6gd.xlarge (Linux, us-west-2),
// bought 14 December 2026.
const EXPIRES = Date.parse("2029-12-13T09:03:43Z");
const INSTANCE = "m6gd.xlarge";

const THRESHOLDS = [1, 7, 30];

const SENT_KEY = (threshold) =>
  "blot:reserved-instance:" + EXPIRES + ":reminded:" + threshold;

// The most urgent threshold reached, or null when none is or the reservation
// has already expired.
function thresholdFor(now, expires = EXPIRES) {
  if (expires <= now) return null;
  const daysLeft = Math.ceil((expires - now) / DAY);
  return THRESHOLDS.find((threshold) => daysLeft <= threshold) || null;
}

// Resolves true if it sent a reminder. Rejects if Redis or the send fails;
// a failed send clears its marker so the next run tries again.
async function checkReservedInstance({ sendEmail, now = Date.now() }) {
  const threshold = thresholdFor(now);
  if (!threshold) return false;

  const key = SENT_KEY(threshold);
  const set = await client.set(key, "1", { NX: true, PX: 60 * DAY });
  if (set === null) return false;

  const daysLeft = Math.ceil((EXPIRES - now) / DAY);

  try {
    await sendEmail({
      instance: INSTANCE,
      expires: new Date(EXPIRES).toUTCString(),
      daysLeft,
      plural: daysLeft !== 1,
    });
  } catch (err) {
    await client.del(key);
    throw err;
  }

  return true;
}

checkReservedInstance.thresholdFor = thresholdFor;
checkReservedInstance.EXPIRES = EXPIRES;

module.exports = checkReservedInstance;
