var client = require("../client");
var email = require("../../helper/email");
var subscriptionLifecycle = require("./subscriptionLifecycle");
var deletionDates = require("./deletionDates");
var key = require("./key");

var DAY_MS = 24 * 60 * 60 * 1000;

// The reminder goes out a week after the first email, as for card payments
// (models/user/overdueReminder)
var REMINDER_AFTER_MS = 7 * DAY_MS;

// Longer than an account stays overdue before Blot deletes it
var CLAIM_SECONDS = 90 * 24 * 60 * 60;

// How far before the stored start a missed payment's start can be and still
// be the same one: PayPal moves last_failed_payment with each retry, which
// can move the start (subscriptionLifecycle.paypalOverdueStartedAtMs). A
// later start is always the same one: a subscription still unpaid when its
// next payment fails too is one episode from its first missed payment, and
// an episode ends only once PayPal shows it paid up (endEpisode).
var SAME_EPISODE_MS = 25 * DAY_MS;

// The missed payment this customer is behind on, as { subscriptionID,
// startedAt }, or null. One missed payment, however many times PayPal
// retries it or reports it, is one episode: its emails are keyed on when it
// started as Blot first saw it (episodeStart).
function episode(user) {
  var startedAt = subscriptionLifecycle.paypalOverdueSince(user);
  if (!startedAt || !user.paypal.id) return null;

  return {
    subscriptionID: user.paypal.id,
    startedAt: startedAt,
    paidAt: lastPaidAt(user.paypal),
  };
}

// When PayPal last took a payment on the subscription, as ms, or null
function lastPaidAt(paypal) {
  var billing = (paypal && paypal.billing_info) || {};
  var time = billing.last_payment && Date.parse(billing.last_payment.time);
  return time || null;
}

// A stored start PayPal has had a payment since is an episode the customer
// paid off, even if Blot missed the event that would have ended it
function sameEpisode(stored, missed) {
  return (
    Boolean(stored) &&
    missed.startedAt > stored - SAME_EPISODE_MS &&
    !(missed.paidAt && missed.paidAt > stored)
  );
}

// When the missed payment started, as Blot first saw it: the start stored
// for this subscription when it is the same missed payment, otherwise the
// one PayPal shows now. With save, a new start is stored, so later calls
// key on it whatever PayPal's retries do to the dates.
async function episodeStart(uid, missed, save) {
  var episodeKey = key.paypalOverdueEpisode(uid, missed.subscriptionID);
  var stored = parseInt(await client.get(episodeKey), 10);

  if (sameEpisode(stored, missed)) return stored;
  if (!save) return missed.startedAt;

  var value = String(missed.startedAt);

  // A start from an earlier missed payment is replaced; otherwise the first
  // caller to store one wins, and the others key on it
  if (stored) {
    await client.set(episodeKey, value, { EX: CLAIM_SECONDS });
  } else if (
    !(await client.set(episodeKey, value, { NX: true, EX: CLAIM_SECONDS }))
  ) {
    var winner = parseInt(await client.get(episodeKey), 10);
    if (sameEpisode(winner, missed)) return winner;
  }

  return missed.startedAt;
}

// PayPal shows the subscription paid up: the next missed payment is a new
// episode
async function endEpisode(uid, subscriptionID) {
  await client.del(key.paypalOverdueEpisode(uid, subscriptionID));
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

  var startedAt = await episodeStart(user.uid, missed, true);

  return await sendOnce(
    key.paypalOverdueEmail(user.uid, missed.subscriptionID, startedAt),
    String(now),
    function () {
      return email.PAYPAL_OVERDUE(user.uid, {
        sites: sites(user),
        dates: deletionDates.overdue(startedAt, now),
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

  var startedAt = await episodeStart(user.uid, missed, false);

  var firstSentAt = parseInt(
    await client.get(
      key.paypalOverdueEmail(user.uid, missed.subscriptionID, startedAt)
    ),
    10
  );

  if (!firstSentAt || now - firstSentAt < REMINDER_AFTER_MS) return false;

  return await sendOnce(
    key.overdueReminderEmail(
      user.uid,
      "paypal-" + missed.subscriptionID + "-" + startedAt
    ),
    "1",
    function () {
      return email.OVERDUE_REMINDER(user.uid, {
        sites: sites(user),
        dates: deletionDates.overdue(startedAt, now),
      });
    }
  );
}

module.exports = {
  endEpisode: endEpisode,
  episode: episode,
  episodeStart: episodeStart,
  lastPaidAt: lastPaidAt,
  sendFirst: sendFirst,
  sendReminder: sendReminder,
  REMINDER_AFTER_MS: REMINDER_AFTER_MS,
};
