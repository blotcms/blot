var client = require("models/client");
var email = require("helper/email");
var subscriptionLifecycle = require("./subscriptionLifecycle");
var deletionDates = require("./deletionDates");
var key = require("./key");

var DAY_MS = 24 * 60 * 60 * 1000;

// The reminder goes out a week after the first email, as for card payments
// (models/user/overdueReminder)
var REMINDER_AFTER_MS = 7 * DAY_MS;

// Longer than an account stays overdue before Blot deletes it
var CLAIM_SECONDS = 90 * 24 * 60 * 60;

// The missed payment this customer is behind on, as { subscriptionID,
// startedAt }, or null. One missed payment, however many times PayPal
// retries it or reports it, is one episode: its emails are keyed on when it
// was due.
function episode(user) {
  var startedAt = subscriptionLifecycle.paypalOverdueSince(user);
  if (!startedAt || !user.paypal.id) return null;

  return { subscriptionID: user.paypal.id, startedAt: startedAt };
}

function sites(user) {
  var count = (user.blogs && user.blogs.length) || 0;
  if (!count) return null;
  return count === 1 ? "your site" : "your sites";
}

// Claims key, sends, and releases the claim if the send fails so the next
// caller tries again. Resolves to whether this call sent it.
async function sendOnce(claimKey, value, send) {
  var claimed = await client.set(claimKey, value, {
    NX: true,
    EX: CLAIM_SECONDS,
  });

  if (!claimed) return false;

  try {
    await send();
  } catch (err) {
    try {
      await client.del(claimKey);
    } catch (delErr) {
      console.error("Failed to release the PayPal overdue claim", delErr);
    }
    throw err;
  }

  return true;
}

// Tells a PayPal customer that a payment failed, once per missed payment,
// whichever of PayPal's webhook and the daily lifecycle run sees it first.
// Resolves to whether this call sent it.
async function sendFirst(user, now) {
  now = now || Date.now();

  var missed = episode(user);
  if (!missed || user.isDisabled) return false;

  return await sendOnce(
    key.paypalOverdueEmail(user.uid, missed.subscriptionID, missed.startedAt),
    String(now),
    function () {
      return email.PAYPAL_OVERDUE(user.uid, {
        sites: sites(user),
        dates: deletionDates.overdue(missed.startedAt, now),
      });
    }
  );
}

// A week after the first email, if the payment is still missing and the
// account still open, reminds the customer what happens if it stays unpaid.
// Resolves to whether this call sent it.
async function sendReminder(user, now) {
  now = now || Date.now();

  var missed = episode(user);
  if (!missed || user.isDisabled) return false;

  var firstSentAt = parseInt(
    await client.get(
      key.paypalOverdueEmail(user.uid, missed.subscriptionID, missed.startedAt)
    ),
    10
  );

  if (!firstSentAt || now - firstSentAt < REMINDER_AFTER_MS) return false;

  return await sendOnce(
    key.overdueReminderEmail(
      user.uid,
      "paypal-" + missed.subscriptionID + "-" + missed.startedAt
    ),
    "1",
    function () {
      return email.OVERDUE_REMINDER(user.uid, {
        sites: sites(user),
        dates: deletionDates.overdue(missed.startedAt, now),
      });
    }
  );
}

module.exports = {
  episode: episode,
  sendFirst: sendFirst,
  sendReminder: sendReminder,
  REMINDER_AFTER_MS: REMINDER_AFTER_MS,
};
