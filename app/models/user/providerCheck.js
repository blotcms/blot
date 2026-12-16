const config = require("../../config");
const paypalAPI = require("../../helper/paypal");
const stripeClients = require("../../helper/stripe");
const plans = require("../plans");
const subscriptionLifecycle = require("./subscriptionLifecycle");
const paypalCapture = require("./paypalCapture");

const ONE_MONTH_MS = 30 * 24 * 60 * 60 * 1000;
const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

// The pinned client: the account's default API version predates 2016-07-06
// and so rejects status: "all" when listing subscriptions
function getStripe() {
  return stripeClients.client();
}

function toMs(value) {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

// Stripe timestamps are in seconds; 0 when missing
// Whether a subscription's current period was never paid: its last invoice
// is the renewal for that period (not a proration for sites added in it)
// and was voided, written off or left open. latest_invoice is expanded by
// the list above; without it the period counts as paid, as before.
function unpaidPeriod(subscription) {
  const invoice = subscription.latest_invoice;

  if (!invoice || typeof invoice !== "object") return false;

  if (invoice.billing_reason !== "subscription_cycle") return false;

  return (
    invoice.status === "void" ||
    invoice.status === "uncollectible" ||
    invoice.status === "open"
  );
}

function secondsToMs(value) {
  return typeof value === "number" && Number.isFinite(value) ? value * 1000 : 0;
}

// The plan's billing interval, from the price list, or null when the plan
// isn't one of ours any more
function paypalIntervalMs(planID) {
  const plan = plans.fromPaypal(planID);
  return plan ? plan.intervalMs : null;
}

// Stripe's own view of the customer's subscriptions, not the copy the
// webhooks cache on the user, which can be stale or name an old subscription
async function stripeReason(user, candidate, now) {
  const customer = user.subscription && user.subscription.customer;

  if (!customer) return null;

  const subscriptions = [];

  try {
    await getStripe()
      .subscriptions.list({
        customer: customer,
        status: "all",
        limit: 100,
        expand: ["data.latest_invoice"],
      })
      .autoPagingEach(function (subscription) {
        subscriptions.push(subscription);
      });
  } catch (err) {
    // A customer that is already gone has nothing left to keep
    if (err && err.code === "resource_missing") return null;
    throw err;
  }

  for (const subscription of subscriptions) {
    const status = subscription.status;

    if (subscription.pause_collection)
      return "Stripe subscription " + subscription.id + " is paused";

    if (status === "active" || status === "trialing" || status === "paused")
      return "Stripe subscription " + subscription.id + " is " + status;

    // Every cancelled subscription gets its own month of grace, not just the
    // one cached on the user, which may be an older one. The later of when
    // it ended and the end of the period it paid for, so one cancelled
    // straight away still waits out the time it was paid for. A period
    // whose invoice was never paid (an unpaid renewal cancelled at once,
    // its invoice voided) wasn't paid for: that one ended when it ended.
    if (status === "canceled") {
      let periodEnd = secondsToMs(subscription.ended_at);

      if (!unpaidPeriod(subscription))
        periodEnd = Math.max(
          periodEnd,
          secondsToMs(subscription.current_period_end),
          secondsToMs(
            subscription.items &&
              subscription.items.data &&
              subscription.items.data[0] &&
              subscription.items.data[0].current_period_end
          )
        );

      if (periodEnd + ONE_MONTH_MS > now)
        return (
          "Stripe subscription " +
          subscription.id +
          " ended " +
          new Date(periodEnd).toISOString()
        );
    }

    // A cancelled account with a subscription Stripe is still trying to
    // collect for is overdue, not cancelled: leave it to the overdue rules
    if (
      candidate.reason === "cancelled" &&
      (status === "past_due" || status === "unpaid" || status === "incomplete")
    )
      return "Stripe subscription " + subscription.id + " is " + status;
  }

  // Only when the overdue subscription is Stripe's: a customer who moved to
  // PayPal keeps their old Stripe record, which is not overdue
  if (candidate.reason === "overdue" && candidate.provider !== "paypal") {
    const id = user.subscription.id;
    const live = subscriptions.find(function (subscription) {
      return subscription.id === id;
    });

    if (!live || (live.status !== "unpaid" && live.status !== "past_due"))
      return (
        "Stripe subscription " +
        id +
        " is " +
        (live ? live.status : "missing") +
        ", not overdue"
      );
  }

  return null;
}

// PayPal's own view of the subscription. Removed only once it is cancelled,
// expired or suspended and a month has passed since the period the last
// payment bought. When the plan isn't in config that period is taken to be a
// year, so a yearly customer is never removed with time left.
async function paypalReason(user, candidate, now) {
  const id = user.paypal && user.paypal.id;

  if (!id) return null;

  const response = await fetch(
    config.paypal.api_base +
      "/v1/billing/subscriptions/" +
      encodeURIComponent(id) +
      paypalAPI.LOOKUP_QUERY,
    {
      headers: {
        Authorization:
          "Basic " +
          Buffer.from(
            config.paypal.client_id + ":" + config.paypal.secret
          ).toString("base64"),
        "Content-Type": "application/json",
      },
    }
  );

  if (response.status === 404) return null;

  if (!response.ok)
    throw new Error("PayPal subscription lookup failed: " + response.status);

  const live = await response.json();
  const status = String(live.status || "").toUpperCase();

  // An account removed for missed PayPal payments goes only if PayPal still
  // shows them missing, and missing since at least two months before now:
  // the stored record can be stale, and an old episode the customer paid
  // off plus a fresh failure must not delete an account within days. The
  // subscription may still be ACTIVE: PayPal suspends it only after several
  // failed payments.
  let behind = subscriptionLifecycle.paypalOverdueStartedAtMs(live);

  // Later failures move PayPal's latest failure forward: the episode's
  // first missed payment, as Blot stored it, counts while PayPal shows no
  // payment since. Required here: paypalOverdue loads the email module.
  if (behind && candidate && candidate.reason === "overdue") {
    const paypalOverdue = require("./paypalOverdue");
    behind = Math.min(
      behind,
      await paypalOverdue.episodeStart(
        user.uid,
        {
          subscriptionID: id,
          startedAt: behind,
          paidAt: paypalOverdue.lastPaidAt(live),
        },
        false
      )
    );
  }

  if (candidate && candidate.reason === "overdue" && behind) {
    if (behind + 2 * ONE_MONTH_MS <= now) return null;

    return (
      "PayPal subscription " +
      id +
      " has been behind on payments only since " +
      new Date(behind).toISOString()
    );
  }

  // Blot took the outstanding balance but PayPal would not reactivate the
  // subscription (dashboard/account/pay-subscription-paypal): suspended with
  // nothing owed, it looks suspended by hand, but the customer has paid
  if (
    status === "SUSPENDED" &&
    !behind &&
    (await paypalCapture.awaitingActivation(user.uid, id))
  )
    return (
      "PayPal subscription " +
      id +
      " was paid through Blot and is waiting to be reactivated"
    );

  if (status === "ACTIVE" || (status === "SUSPENDED" && behind))
    return (
      "PayPal subscription " +
      id +
      " is " +
      status +
      (behind ? ", behind on payments rather than cancelled" : "")
    );

  if (status !== "CANCELLED" && status !== "EXPIRED" && status !== "SUSPENDED")
    return "PayPal subscription " + id + " is " + (status || "unknown");

  const lastPayment = toMs(
    live.billing_info &&
      live.billing_info.last_payment &&
      live.billing_info.last_payment.time
  );

  if (!lastPayment) return null;

  const paidThrough =
    lastPayment + (paypalIntervalMs(live.plan_id) || ONE_YEAR_MS);

  if (paidThrough + ONE_MONTH_MS > now)
    return (
      "PayPal subscription " +
      id +
      " was paid through " +
      new Date(paidThrough).toISOString()
    );

  return null;
}

// Asks Stripe and PayPal, just before an account is removed, whether it
// should stay. Resolves to a reason to keep it, or null to go ahead. Rejects
// when a provider can't be reached, so the account is left for the next run.
module.exports = async function providerCheck(user, candidate, now) {
  now = now || Date.now();

  return (
    (await stripeReason(user, candidate, now)) ||
    (await paypalReason(user, candidate, now))
  );
};

module.exports._setStripe = function (client) {
  stripeClients._set({ client: client });
};
