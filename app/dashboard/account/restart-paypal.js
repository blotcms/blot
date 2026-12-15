const Express = require("express");
const config = require("config");
const plans = require("models/plans");
const User = require("models/user");
const subscriptionLifecycle = require("models/user/subscriptionLifecycle");
const paypalAPI = require("helper/paypal");
const prettyDate = require("helper/prettyDate");

// Restarting a cancelled PayPal subscription. PayPal can't reactivate a
// cancelled subscription, so the customer approves a new one on PayPal,
// which replaces the old one on their account. Until the old one's paid
// period ends, the new one starts then (PayPal's start_time), so nothing is
// charged twice. An account already closed starts paying today, and
// reopens once PayPal reports the new subscription ACTIVE
// (dashboard/webhooks/paypal_webhook).
const RestartPaypal = new Express.Router();

function webhook() {
  // Required here: the webhook module loads models this router's parent
  // also loads
  return require("dashboard/webhooks/paypal_webhook");
}

const PAGE = "/sites/account/subscription/restart/paypal";

// PayPal won't start a subscription in the past, and a start_time only a
// moment away can have passed by the time the customer approves
const MIN_DELAY_MS = 10 * 60 * 1000;

// A PayPal customer whose subscription has stopped, cancelled or expired
// (models/user/extend). Not one behind on payments, which has the overdue
// payment page, nor one whose plan is a live Stripe subscription.
function canRestart(user) {
  return Boolean(user && user.paypalCanRestart);
}

// The PayPal plan the new subscription is on: the old one's, if Blot still
// accepts new subscriptions on it, so the price stays as it was. Otherwise
// the monthly plan in the old one's currency, or in USD.
function planFor(user) {
  const accepted = plans.paypalPlanIdsForSignUp();
  const old = user.paypal.plan_id;

  if (old && accepted.includes(old)) return old;

  const previous = plans.fromPaypal(old);
  const currency = previous && previous.currency;

  for (const candidate of [currency, "usd"]) {
    const plan = candidate && plans.current("month", candidate);
    const id = plan && plan.paypal.find((id) => accepted.includes(id));
    if (id) return id;
  }

  return null;
}

// When the new subscription starts: the end of the old one's paid period,
// or null to start now
function startFor(user, now) {
  const end = subscriptionLifecycle.paypalPeriodEndAtMs(user.paypal);
  return end && end > now + MIN_DELAY_MS ? end : null;
}

RestartPaypal.use(function (req, res, next) {
  if (!canRestart(req.user)) return res.redirect("/sites/account");
  next();
});

RestartPaypal.get("/", function (req, res, next) {
  const planID = planFor(req.user);
  if (!planID) return next(new Error("PayPal isn't available right now"));

  const plan = plans.fromPaypal(planID);
  const quantity = Math.max(1, req.user.blogs.length);
  const start = startFor(req.user, Date.now());

  res.render("dashboard/account/restart-paypal", {
    title: "Restart your subscription",
    breadcrumb: "Restart",
    paypal_client_id: config.paypal.client_id,
    paypal_currency: plan.currency.toUpperCase(),
    paypal_plan_id: planID,
    paypal_quantity: quantity,
    paypal_start_time: start ? new Date(start).toISOString() : "",
    price: plans.format(plan.amount * quantity, plan.currency),
    interval: plan.interval,
    starts: start ? prettyDate(start) : "",
  });
});

// PayPal's onApprove sends the customer here with the new subscription's id
RestartPaypal.get("/approved", async function (req, res, next) {
  const id = req.query.subscriptionID;

  if (typeof id !== "string" || !id) return res.redirect(PAGE);

  let paypal;

  try {
    const response = await paypalAPI.request(
      "GET",
      paypalAPI.subscriptionPath(id)
    );
    paypal = response.status === 200 ? response.body : null;
  } catch (err) {
    return next(err);
  }

  // Only a live subscription on a plan Blot sells, as at sign-up
  if (
    !paypal ||
    paypal.id !== id ||
    !["ACTIVE", "APPROVED"].includes(paypal.status) ||
    !plans.paypalPlanIdsForSignUp().includes(paypal.plan_id)
  ) {
    return res.message(
      PAGE,
      new Error("PayPal could not confirm your subscription. Please try again.")
    );
  }

  try {
    // Replaces the old subscription and its lookup key (models/user/set),
    // and refuses one another account already has
    await User.set(req.user.uid, { paypal });
  } catch (err) {
    if (err.code === "EEXISTS")
      return res.message(
        PAGE,
        new Error("That PayPal subscription belongs to another account.")
      );
    return next(err);
  }

  try {
    // As PayPal's webhook would: reopens a closed account once the new
    // subscription is ACTIVE, from the stored account flag. If this fails,
    // PayPal's ACTIVATED webhook does it.
    await webhook().updateSubscription(id);
  } catch (err) {
    console.error("Could not refresh PayPal subscription", id, err);
  }

  res.message("/sites/account", "Restarted your subscription");
});

module.exports = RestartPaypal;
module.exports.canRestart = canRestart;
module.exports.planFor = planFor;
module.exports.startFor = startFor;
