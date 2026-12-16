const client = require("../client");
const email = require("../../helper/email");
const overdueSince = require("./overdueSince");
const key = require("./key");
const deletionDates = require("./deletionDates");
const paypalOverdue = require("./paypalOverdue");

const DAY_MS = 24 * 60 * 60 * 1000;

// How long after a renewal falls overdue the reminder goes out. The first
// email (OVERDUE, or CONFIRM_PAYMENT when the bank wants 3D Secure) goes out
// straight away.
const AFTER_MS = 7 * DAY_MS;

// The least notice of its closure an overdue account gets: Blot closes it no
// sooner than this after the reminder, which gives that date
const NOTICE_MS = 7 * DAY_MS;

// Longer than an invoice stays open before Blot closes the account. The
// claim's value is when the reminder was sent, in ms.
const CLAIM_SECONDS = 90 * 24 * 60 * 60;

// "your site", "your sites", or null when the account has no sites
function sites(user) {
  const count = (user.blogs && user.blogs.length) || 0;
  if (!count) return null;
  return count === 1 ? "your site" : "your sites";
}

// When the reminder for this invoice was sent, in ms, or null if it wasn't.
// Claims written before the value held the time say "1": their age comes
// from how much of their expiry is left.
async function sentAt(uid, invoiceId, now) {
  now = now || Date.now();

  const claim = key.overdueReminderEmail(uid, invoiceId);
  const value = await client.get(claim);

  if (!value) return null;

  const sent = parseInt(value, 10);
  if (sent > 1) return sent;

  const ttl = await client.pTTL(claim);
  if (ttl < 0) return null;

  return now - (CLAIM_SECONDS * 1000 - ttl);
}

// Whether the lifecycle job may close an overdue account (overdue is
// removal.overdueFor's result): only once it was reminded, at least
// NOTICE_MS ago, of this unpaid invoice. One with no open invoice to remind
// it of, or whose customer has cancelled and so is never reminded (see
// send), can close when its schedule says.
async function allowsClosure(user, overdue, now) {
  now = now || Date.now();

  if (!overdue || !overdue.invoiceId) return true;

  if (user.subscription && user.subscription.cancel_at_period_end) return true;

  const sent = await sentAt(user.uid, overdue.invoiceId, now);

  return Boolean(sent && sent + NOTICE_MS <= now);
}

// Reminds a customer whose renewal is still unpaid a week after it fell
// overdue that Blot will close their account and take their sites offline,
// on a date at least NOTICE_MS away. Once per unpaid renewal: the claim is
// keyed on its invoice. Resolves to whether this call sent it. If the send
// fails the claim is released, so the next run tries again, and the error
// is thrown.
async function send(user, now) {
  now = now || Date.now();

  // A PayPal customer behind on payments: the first email too, in case
  // PayPal's webhook never brought it, then the reminder a week after it
  if (paypalOverdue.episode(user || {})) {
    const first = await paypalOverdue.sendFirst(user, now);
    const reminded = await paypalOverdue.sendReminder(user, now);
    return first || reminded;
  }

  const subscription = user && user.subscription;

  if (!overdueSince.overdueStatus(user)) return false;

  if (
    user.isDisabled ||
    subscription.pause_collection ||
    subscription.cancel_at_period_end
  )
    return false;

  const invoice = await overdueSince.openInvoice(user);

  if (!invoice || now - invoice.overdueAt * 1000 < AFTER_MS) return false;

  const claim = key.overdueReminderEmail(user.uid, invoice.id);

  const claimed = await client.set(claim, String(now), {
    NX: true,
    EX: CLAIM_SECONDS,
  });

  if (!claimed) return false;

  try {
    await email.OVERDUE_REMINDER(user.uid, {
      sites: sites(user),
      dates: deletionDates.overdue(
        invoice.overdueAt * 1000,
        now,
        null,
        now + NOTICE_MS
      ),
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

module.exports = {
  send: send,
  sentAt: sentAt,
  allowsClosure: allowsClosure,
  AFTER_MS: AFTER_MS,
  NOTICE_MS: NOTICE_MS,
};
