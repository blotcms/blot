const getById = require("./getById");
const getAllIds = require("./getAllIds");
const email = require("../../helper/email");
const lock = require("../../helper/lock");
const client = require("../client");
const debug = require("debug")("blot:user:scheduleSubscriptionEmail");
const plans = require("../plans");
const subscriptionLifecycle = require("./subscriptionLifecycle");

// The number of days before a subscription is renewed or
// expired to send an email notification to the customer.
const DAYS_WARNING = 8;
const SECONDS_IN_DAY = 24 * 60 * 60;
const MS_IN_DAY = SECONDS_IN_DAY * 1000;
const MIN_MONTH_SECONDS = 27 * SECONDS_IN_DAY;
const MAX_MONTH_SECONDS = 32 * SECONDS_IN_DAY;

// The warning goes out at most DAYS_WARNING days before the period ends, so
// the marker outlives the period it guards by a wide margin
const SENT_MARKER_TTL_MS = 40 * MS_IN_DAY;

function roughlyOneMonth(seconds) {
  return seconds >= MIN_MONTH_SECONDS && seconds <= MAX_MONTH_SECONDS;
}

function isFirstMonthlyRenewal(subscription) {
  if (
    !subscription ||
    !subscription.plan ||
    subscription.plan.interval !== "month"
  )
    return false;

  const created = subscription.created;
  const periodStart = subscription.current_period_start;
  const periodEnd = subscription.current_period_end;

  if (!created || !periodStart || !periodEnd) return false;

  const currentPeriodLength = periodEnd - periodStart;
  const timeFromStartToRenewal = periodEnd - created;

  return (
    roughlyOneMonth(currentPeriodLength) &&
    roughlyOneMonth(timeFromStartToRenewal)
  );
}

function sentKey(uid, periodEnd) {
  return "subscription-email:" + uid + ":" + periodEnd;
}

// Short claim held while a send is in progress (longer than any send)
const SENDING_CLAIM_TTL_MS = 10 * 60 * 1000;

function sendingKey(uid, periodEnd) {
  return "subscription-email:sending:" + uid + ":" + periodEnd;
}

// Which email, if any, is this user due right now? Pure: returns
// { name, periodEnd } where name is the helper/email method to call, or null.
// A user is due from the warning date (the period end minus DAYS_WARNING)
// until the period ends.
function decide(user, now) {
  if (now === undefined) now = Date.now();

  if (paypalRenews(user)) return decidePaypal(user, now);

  // This user does not have a subscription through Stripe
  if (!user || !user.subscription || !user.subscription.current_period_end)
    return null;

  const subscription = user.subscription;

  // For monthly subscriptions, we only send a warning for the first renewal.
  if (
    subscription.plan &&
    subscription.plan.interval === "month" &&
    !isFirstMonthlyRenewal(subscription)
  )
    return null;

  // Stripe uses a seconds timestamp vs. JavaScript's ms
  const periodEnd = subscription.current_period_end;
  const periodEndMs = periodEnd * 1000;
  const warningMs = periodEndMs - DAYS_WARNING * MS_IN_DAY;

  if (now < warningMs || now >= periodEndMs) return null;

  if (subscription.cancel_at_period_end)
    return { name: "UPCOMING_EXPIRY", periodEnd: periodEnd };

  if (subscription.status === "active") {
    if (isFirstMonthlyRenewal(subscription))
      return { name: "UPCOMING_MONTHLY_FIRST_RENEWAL", periodEnd: periodEnd };

    return { name: "UPCOMING_RENEWAL", periodEnd: periodEnd };
  }

  return null;
}

// Whether the customer's plan is a PayPal subscription that renews: one that
// is ACTIVE and has taken over from any Stripe subscription
function paypalRenews(user) {
  return Boolean(
    user &&
    user.paypal &&
    String(user.paypal.status).toUpperCase() === "ACTIVE" &&
    subscriptionLifecycle.paypalIsCurrent(user)
  );
}

// PayPal subscribers on a yearly plan get the same renewal email as card
// customers, at the same point. Monthly ones don't: a card customer's first
// monthly renewal email offers switching to annual billing, which PayPal
// subscriptions can't do. The period is keyed in seconds, as for Stripe.
function decidePaypal(user, now) {
  const plan = plans.fromPaypal(user.paypal.plan_id);
  if (!plan || plan.interval !== "year") return null;

  // Behind on payments: the overdue emails speak for it
  if (subscriptionLifecycle.paypalOverdueStartedAtMs(user.paypal)) return null;

  const next = subscriptionLifecycle.toMs(
    user.paypal.billing_info && user.paypal.billing_info.next_billing_time
  );
  if (!next) return null;

  const warningMs = next - DAYS_WARNING * MS_IN_DAY;
  if (now < warningMs || now >= next) return null;

  return { name: "UPCOMING_RENEWAL", periodEnd: Math.floor(next / 1000) };
}

// An ACTIVE PayPal subscription stored without its next billing time (an
// old record, or one saved from a partial webhook): ask PayPal for it,
// saving PayPal's view, rather than skip the customer
async function withNextBillingTime(user) {
  if (
    !paypalRenews(user) ||
    !user.paypal.id ||
    (user.paypal.billing_info && user.paypal.billing_info.next_billing_time)
  )
    return user;

  try {
    // Required here: the webhook module loads models/user
    await require("../../dashboard/webhooks/paypal_webhook").updateSubscription(
      user.paypal.id
    );
  } catch (err) {
    console.error("Could not refresh PayPal subscription", user.uid, err);
    return user;
  }

  return await getUser(user.uid);
}

function getUser(uid) {
  return getById(uid);
}

async function sendEmail(name, uid) {
  await email[name](uid, {});
}

// Sends the user's warning email if they are due one and nobody has sent it
// for this billing period. Resolves to the email name sent, or null. The
// durable sent marker is set only after the send succeeds; a short sending
// claim keeps concurrent runs from sending at the same time. If the send
// fails the claim is removed so the next scan tries again. A crash between
// the send and the durable marker can resend after the claim expires, which
// is accepted: a duplicate warning beats a lost one.
async function sendForUser(uid, now) {
  const user = await withNextBillingTime(await getUser(uid));
  const decision = decide(user, now);

  if (!decision) return null;

  const durable = sentKey(uid, decision.periodEnd);
  const claim = sendingKey(uid, decision.periodEnd);

  if (await client.exists(durable)) return null;

  const won = await lock.once(claim, SENDING_CLAIM_TTL_MS);

  if (!won) return null;

  // Another run may have sent, set the marker and released its claim between
  // our first check and winning the claim here; look again before sending.
  if (await client.exists(durable)) {
    await client.del(claim);
    return null;
  }

  debug(uid, user.email, "Sending", decision.name);

  try {
    await sendEmail(decision.name, uid);
  } catch (err) {
    await client.del(claim);
    throw err;
  }

  await client.set(durable, "1", { PX: SENT_MARKER_TTL_MS });
  await client.del(claim);

  return decision.name;
}

// Run daily. Looks at every user, so it needs no per-process timers, picks up
// subscription changes made after sign-up, and is safe in any number of
// processes. An error for one user doesn't stop the rest. Resolves to the
// number of emails sent.
async function scan(now) {
  const uids = await getAllIds();
  let sent = 0;

  for (let i = 0; i < uids.length; i++) {
    try {
      if (await sendForUser(uids[i], now)) sent++;
    } catch (err) {
      console.error("Error sending subscription email for", uids[i], err);
    }
  }

  return sent;
}

module.exports = {
  decide: decide,
  sendForUser: sendForUser,
  scan: scan,
  sentKey: sentKey,
  sendingKey: sendingKey,
  SENDING_CLAIM_TTL_MS: SENDING_CLAIM_TTL_MS,
  SENT_MARKER_TTL_MS: SENT_MARKER_TTL_MS,
};
