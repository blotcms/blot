const plans = require("models/plans");

const DAY_MS = 24 * 60 * 60 * 1000;
const ONE_MONTH_MS = 30 * DAY_MS;

// The furthest before a PayPal failure the missed payment's due date is
// trusted (see paypalOverdueStartedAtMs): PayPal's retries of one missed
// payment span about ten days
const DUE_BEFORE_FAILURE_MS = 15 * DAY_MS;

function toMs(value) {
  if (!value) return null;

  if (value instanceof Date) return value.getTime();

  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return value < 1e12 ? value * 1000 : value;
  }

  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }

  return null;
}

function resolvePaypalIntervalMs(paypal) {
  if (!paypal || !paypal.plan_id) return null;

  const plan = plans.fromPaypal(paypal.plan_id);
  return plan ? plan.intervalMs : null;
}

// API versions since 2025-03-31 give the period on the subscription's item.
// A subscription cancelled before its period ran out (an unpaid renewal
// cancelled at once) ended when it was cancelled: Stripe leaves
// current_period_end where the unpaid period would have ended.
function stripePeriodEndAtMs(subscription) {
  if (!subscription) return null;

  const item =
    subscription.items && subscription.items.data && subscription.items.data[0];

  const periodEnd = toMs(
    subscription.current_period_end || (item && item.current_period_end)
  );

  const endedAt =
    subscription.status === "canceled" ? toMs(subscription.ended_at) : null;

  if (endedAt && (!periodEnd || endedAt < periodEnd)) return endedAt;

  return periodEnd;
}

function paypalPeriodEndAtMs(paypal) {
  if (!paypal) return null;

  // A subscription that restarted a cancelled one starts when the old one's
  // paid period ends (dashboard/account/restart-paypal), so until it has
  // taken a payment it is paid up to its start, even cancelled before then
  // and after that date has passed
  const startMs = toMs(paypal.start_time);
  const endMs = paypalBilledUntilMs(paypal);
  const paid = paypal.billing_info && paypal.billing_info.last_payment;
  if (startMs && !paid && !(endMs && endMs > startMs)) return startMs;

  return endMs;
}

function paypalBilledUntilMs(paypal) {
  const nextBilling = toMs(
    paypal.billing_info && paypal.billing_info.next_billing_time
  );
  if (nextBilling) return nextBilling;

  const lastPayment = toMs(
    paypal.billing_info &&
      paypal.billing_info.last_payment &&
      paypal.billing_info.last_payment.time
  );

  const intervalMs = resolvePaypalIntervalMs(paypal);
  if (lastPayment && intervalMs) return lastPayment + intervalMs;

  return toMs(paypal.status_update_time);
}

// Stripe statuses of a subscription Stripe is still running or collecting
// for: while it has one, the Stripe subscription is the customer's plan
const STRIPE_LIVE = ["active", "trialing", "past_due", "unpaid"];

function stripeIsLive(stripe) {
  return Boolean(stripe && STRIPE_LIVE.indexOf(stripe.status) > -1);
}

// Whether a PayPal subscription has taken over from any Stripe one: it is
// ACTIVE, or PayPal suspended it for missed payments and the Stripe
// subscription is over (a customer who left Stripe for PayPal keeps their
// old, cancelled Stripe record). The suspended one is overdue, not
// cancelled through the old Stripe period.
function paypalTakesOver(user) {
  const paypal = user && user.paypal;
  if (!paypal || !paypal.status) return false;

  const status = String(paypal.status).toUpperCase();
  if (status === "ACTIVE") return true;

  return (
    status === "SUSPENDED" &&
    Boolean(paypalOverdueStartedAtMs(paypal)) &&
    !stripeIsLive(user.subscription)
  );
}

// Whether the PayPal record is the customer's plan: a Stripe customer's
// leftover PayPal record is history, and PayPal only takes over from Stripe
// as paypalTakesOver says (the same rule as models/user/extend)
function paypalIsCurrent(user) {
  const paypal = user && user.paypal;
  if (!paypal || !paypal.status) return false;

  const stripe = user.subscription;
  return paypalTakesOver(user) || !(stripe && stripe.customer);
}

// When the first payment a PayPal subscription missed was due, as ms, or
// null if it isn't behind on payments. PayPal retries a failed payment
// twice, five days apart, before it counts a failure, and suspends the
// subscription only after payment_failure_threshold (3) failures, so the
// subscription can stay ACTIVE for a while after it first missed one. The
// missed payment was due one interval after the last one that went
// through; failing that, the last failure, or when it was suspended.
// PayPal moves last_failed_payment on each retry, so the due date counts
// while it is close to the failure; an older one (a last payment long ago,
// before a pause or a plan change) would put the start months back, so the
// start is then taken as DUE_BEFORE_FAILURE_MS before the failure.
// A subscription suspended without any failed payment (by hand on PayPal)
// is not overdue.
function paypalOverdueStartedAtMs(paypal) {
  if (!paypal || !paypal.status) return null;

  const status = String(paypal.status).toUpperCase();
  if (status !== "ACTIVE" && status !== "SUSPENDED") return null;

  const billing = paypal.billing_info || {};
  const failed = toMs(
    billing.last_failed_payment && billing.last_failed_payment.time
  );
  const paid = toMs(billing.last_payment && billing.last_payment.time);
  const failures = parseInt(billing.failed_payments_count, 10) || 0;
  const outstanding = parseFloat(
    billing.outstanding_balance && billing.outstanding_balance.value
  );

  const behind =
    failures > 0 ||
    (failed && (!paid || failed > paid)) ||
    (status === "SUSPENDED" && outstanding > 0);

  if (!behind) return null;

  const intervalMs = resolvePaypalIntervalMs(paypal);
  const due = paid && intervalMs ? paid + intervalMs : null;

  if (due && failed)
    return Math.min(failed, Math.max(due, failed - DUE_BEFORE_FAILURE_MS));

  return due || failed || toMs(paypal.status_update_time) || null;
}

function shouldDisableFromStripeSubscription(subscription, now) {
  now = now || Date.now();

  if (!subscription) return false;

  if (subscription.status === "canceled") return true;

  if (subscription.cancel_at_period_end) {
    const periodEnd = stripePeriodEndAtMs(subscription);
    return Boolean(periodEnd && periodEnd <= now);
  }

  return false;
}

function shouldDisableFromPaypalSubscription(paypal, now) {
  now = now || Date.now();

  if (!paypal || !paypal.status) return false;

  const status = paypal.status.toUpperCase();
  if (status === "EXPIRED") return true;

  // A subscription PayPal suspended for missed payments is overdue, like a
  // Stripe past_due one: its sites stay up through the same grace period,
  // and the daily lifecycle run closes it a month after the first missed
  // payment. Only one suspended by hand closes at once.
  if (status === "SUSPENDED") return !paypalOverdueStartedAtMs(paypal);

  if (status !== "CANCELLED") return false;

  const periodEnd = paypalPeriodEndAtMs(paypal);
  return Boolean(periodEnd && periodEnd <= now);
}

function cancellationDetails(user, now) {
  now = now || Date.now();

  const stripe = user && user.subscription;
  const paypal = user && user.paypal;

  const stripePeriodEnd = stripePeriodEndAtMs(stripe);
  const stripeStatus = stripe && stripe.status;
  const stripeIsActiveStatus =
    stripeStatus === "active" || stripeStatus === "trialing";
  const stripeActive =
    Boolean(stripe && stripeIsActiveStatus) &&
    (!stripePeriodEnd || stripePeriodEnd > now);

  const paypalStatus = paypal && paypal.status && paypal.status.toUpperCase();
  // Suspended for missed payments, once it has taken over from Stripe, is
  // overdue rather than cancelled (see overdueDetails)
  const paypalActive = paypalTakesOver(user);

  if (stripeActive || paypalActive) {
    return {
      cancelled: false,
      provider: null,
      periodEndedAt: null,
      periodEnded: false,
    };
  }

  const cancellationCandidates = [];

  if (stripe) {
    const stripeCancelled =
      stripe.status === "canceled" || stripe.cancel_at_period_end;

    if (stripeCancelled) {
      cancellationCandidates.push({
        cancelled: true,
        provider: "stripe",
        periodEndedAt: stripePeriodEnd,
        periodEnded: Boolean(stripePeriodEnd && stripePeriodEnd <= now),
      });
    }
  }

  if (paypalStatus) {
    const paypalPeriodEnd = paypalPeriodEndAtMs(paypal);
    // Suspended for missed payments is overdue, not cancelled: see
    // overdueDetails
    const cancelled =
      paypalStatus === "CANCELLED" ||
      paypalStatus === "EXPIRED" ||
      (paypalStatus === "SUSPENDED" && !paypalOverdueStartedAtMs(paypal));

    if (cancelled) {
      cancellationCandidates.push({
        cancelled: true,
        provider: "paypal",
        periodEndedAt: paypalPeriodEnd,
        periodEnded: Boolean(paypalPeriodEnd && paypalPeriodEnd <= now),
      });
    }
  }

  if (cancellationCandidates.length) {
    cancellationCandidates.sort(function (a, b) {
      if (a.periodEndedAt && b.periodEndedAt)
        return b.periodEndedAt - a.periodEndedAt;
      if (a.periodEndedAt) return -1;
      if (b.periodEndedAt) return 1;
      return 0;
    });

    return cancellationCandidates[0];
  }

  return {
    cancelled: false,
    provider: null,
    periodEndedAt: null,
    periodEnded: false,
  };
}

// A subscription cancelled within 30 days of starting gets the first-period
// cancellation email. PayPal's start_time wins, then Stripe's timestamps.
function isFirstPeriod(user, now) {
  now = now || Date.now();

  const startMs =
    toMs(user && user.paypal && user.paypal.start_time) ||
    toMs(user && user.subscription && user.subscription.created) ||
    toMs(user && user.subscription && user.subscription.current_period_start);

  // Not one that hasn't started: it restarted an older subscription
  return Boolean(startMs && startMs <= now && now - startMs <= ONE_MONTH_MS);
}

function deletionDue(user, now, graceMs) {
  now = now || Date.now();
  graceMs = typeof graceMs === "number" ? graceMs : ONE_MONTH_MS;

  const details = cancellationDetails(user, now);
  if (!details.cancelled || !details.periodEndedAt) return false;

  return details.periodEndedAt + graceMs <= now;
}

// When a cancelled subscription's paid period ends and the account closes,
// as ms, or null if it isn't cancelled. Unlike cancellationDetails this also
// answers while a cancelled subscription is still running to the end of its
// paid period.
function cancelledPeriodEndAtMs(user, now) {
  now = now || Date.now();

  const details = cancellationDetails(user, now);
  if (details.cancelled) return details.periodEndedAt || null;

  const stripe = user && user.subscription;
  if (stripe && stripe.cancel_at_period_end && stripe.status !== "canceled")
    return stripePeriodEndAtMs(stripe);

  const paypal = user && user.paypal;
  if (paypal && String(paypal.status).toUpperCase() === "CANCELLED")
    return paypalPeriodEndAtMs(paypal);

  return null;
}

// When an account closes and when Blot deletes it, as ms: a cancelled one
// closes when its paid period ends and is deleted a month later (see
// deletionDue), an overdue one closes a month after its renewal failed and
// is deleted a month after that (see overdueDetails). Null when neither
// applies.
function cancelledSchedule(user, now) {
  const periodEnd = cancelledPeriodEndAtMs(user, now);
  if (!periodEnd) return null;

  return { closesAt: periodEnd, deletesAt: periodEnd + ONE_MONTH_MS };
}

function overdueSchedule(startedAtMs) {
  if (!startedAtMs) return null;

  return {
    closesAt: startedAtMs + ONE_MONTH_MS,
    deletesAt: startedAtMs + 2 * ONE_MONTH_MS,
  };
}

// When the customer's current PayPal subscription first missed a payment,
// or null (see paypalOverdueStartedAtMs)
function paypalOverdueSince(user) {
  if (!paypalIsCurrent(user)) return null;
  return paypalOverdueStartedAtMs(user.paypal);
}

const NOT_OVERDUE = {
  overdue: false,
  startedAt: null,
  phase: null,
  provider: null,
};

// startedAtMs optionally overrides when the Stripe subscription went
// overdue. Stripe rolls current_period_end forward on unpaid subscriptions,
// so for those the caller should pass the date from models/user/overdueSince
// instead. A PayPal subscription behind on payments is overdue from the
// first payment it missed, on the same schedule: paypalStartedAtMs, when
// Blot stored one for this episode (models/user/paypalOverdue), keeps the
// first missed payment's start while later ones fail too.
function overdueDetails(user, now, startedAtMs, paypalStartedAtMs) {
  now = now || Date.now();

  const stripe = user && user.subscription;
  let startedAt = null;

  if (stripe && (stripe.status === "past_due" || stripe.status === "unpaid"))
    startedAt = startedAtMs || stripePeriodEndAtMs(stripe);

  let provider = startedAt && startedAt <= now ? "stripe" : null;

  // Not once Stripe has taken over: a Stripe subscription that isn't
  // overdue means the PayPal record is history
  if (!provider && !(stripe && stripe.status === "active")) {
    startedAt = paypalOverdueSince(user);
    if (startedAt && paypalStartedAtMs)
      startedAt = Math.min(startedAt, paypalStartedAtMs);
    provider = "paypal";
  }

  if (!startedAt || startedAt > now) return Object.assign({}, NOT_OVERDUE);

  const elapsed = now - startedAt;
  let phase = "grace_active";

  if (elapsed >= 2 * ONE_MONTH_MS) phase = "deletion_flow";
  else if (elapsed >= ONE_MONTH_MS) phase = "disabled_grace";

  return {
    overdue: true,
    startedAt: startedAt,
    phase: phase,
    provider: provider,
  };
}

module.exports = {
  ONE_MONTH_MS: ONE_MONTH_MS,
  cancellationDetails: cancellationDetails,
  cancelledPeriodEndAtMs: cancelledPeriodEndAtMs,
  cancelledSchedule: cancelledSchedule,
  deletionDue: deletionDue,
  isFirstPeriod: isFirstPeriod,
  overdueDetails: overdueDetails,
  overdueSchedule: overdueSchedule,
  paypalIsCurrent: paypalIsCurrent,
  paypalOverdueSince: paypalOverdueSince,
  paypalOverdueStartedAtMs: paypalOverdueStartedAtMs,
  paypalPeriodEndAtMs: paypalPeriodEndAtMs,
  paypalTakesOver: paypalTakesOver,
  shouldDisableFromPaypalSubscription: shouldDisableFromPaypalSubscription,
  shouldDisableFromStripeSubscription: shouldDisableFromStripeSubscription,
  stripePeriodEndAtMs: stripePeriodEndAtMs,
  toMs: toMs,
};
