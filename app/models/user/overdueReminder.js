var client = require("models/client");
var email = require("helper/email");
var overdueSince = require("./overdueSince");
var key = require("./key");
var deletionDates = require("./deletionDates");
var paypalOverdue = require("./paypalOverdue");

var DAY_MS = 24 * 60 * 60 * 1000;

// How long after a renewal first fails the reminder goes out. The first
// email (OVERDUE, or CONFIRM_PAYMENT when the bank wants 3D Secure) goes out
// straight away.
var AFTER_MS = 7 * DAY_MS;

// Longer than an invoice stays open before Blot closes the account
var CLAIM_SECONDS = 90 * 24 * 60 * 60;

// "your site", "your sites", or null when the account has no sites
function sites(user) {
  var count = (user.blogs && user.blogs.length) || 0;
  if (!count) return null;
  return count === 1 ? "your site" : "your sites";
}

// Reminds a customer whose renewal is still unpaid a week after it failed
// that Blot will close their account and take their sites offline. Once per
// failed renewal: the claim is keyed on its invoice. Resolves to whether
// this call sent it. If the send fails the claim is released, so the next
// run tries again, and the error is thrown.
async function send(user, now) {
  now = now || Date.now();

  // A PayPal customer behind on payments: the first email too, in case
  // PayPal's webhook never brought it, then the reminder a week after it
  if (paypalOverdue.episode(user || {})) {
    var first = await paypalOverdue.sendFirst(user, now);
    var reminded = await paypalOverdue.sendReminder(user, now);
    return first || reminded;
  }

  var subscription = user && user.subscription;

  if (
    !subscription ||
    !subscription.id ||
    (subscription.status !== "past_due" && subscription.status !== "unpaid")
  )
    return false;

  if (
    user.isDisabled ||
    subscription.pause_collection ||
    subscription.cancel_at_period_end
  )
    return false;

  var invoice = await overdueSince.firstOpenInvoice(subscription.id);

  if (!invoice || now - invoice.created * 1000 < AFTER_MS) return false;

  var claim = key.overdueReminderEmail(user.uid, invoice.id);

  var claimed = await client.set(claim, "1", { NX: true, EX: CLAIM_SECONDS });

  if (!claimed) return false;

  try {
    await email.OVERDUE_REMINDER(user.uid, {
      sites: sites(user),
      dates: deletionDates.overdue(invoice.created * 1000, now),
    });
  } catch (err) {
    try {
      await client.del(claim);
    } catch (delErr) {
      console.error("Failed to release the overdue reminder claim", delErr);
    }
    throw err;
  }

  return true;
}

module.exports = { send: send, AFTER_MS: AFTER_MS };
