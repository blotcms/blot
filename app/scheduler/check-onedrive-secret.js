// Reminds the admin before the OneDrive app secrets expire (the "Blot" and
// "Blot Dev" apps in the Microsoft Entra admin centre). When they expire
// nobody can connect OneDrive and token refreshes fail. The expiry is
// hard-coded: when you rotate the secrets, update EXPIRES and delete the old
// secrets (the email lists the steps).
//
// One email when 30 days are left, one at 7 and one at 1. A threshold whose
// day was missed (a failed send, a deploy during the run) is sent on the next
// daily run, and only the most urgent one is sent.
const client = require("../models/client");

const DAY = 24 * 60 * 60 * 1000;

const EXPIRES = Date.parse("2028-12-15");

const THRESHOLDS = [1, 7, 30];

const SENT_KEY = (threshold) =>
  "blog:onedrive-secret:" + EXPIRES + ":reminded:" + threshold;

// The most urgent threshold reached, or null when none is or the secrets
// have already expired.
function thresholdFor(now, expires = EXPIRES) {
  if (expires <= now) return null;
  const daysLeft = Math.ceil((expires - now) / DAY);
  return THRESHOLDS.find((threshold) => daysLeft <= threshold) || null;
}

// Resolves true if it sent a reminder. Rejects if Redis or the send fails;
// a failed send clears its marker so the next run tries again.
async function checkOneDriveSecret({ sendEmail, now = Date.now() }) {
  const threshold = thresholdFor(now);
  if (!threshold) return false;

  const key = SENT_KEY(threshold);
  const set = await client.set(key, "1", { NX: true, PX: 60 * DAY });
  if (set === null) return false;

  const daysLeft = Math.ceil((EXPIRES - now) / DAY);

  try {
    await sendEmail({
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

checkOneDriveSecret.thresholdFor = thresholdFor;
checkOneDriveSecret.EXPIRES = EXPIRES;

module.exports = checkOneDriveSecret;
