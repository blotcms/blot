const Express = require("express");
const config = require("../../config");
const plans = require("../../models/plans");
const User = require("../../models/user");
const subscriptionLifecycle = require("../../models/user/subscriptionLifecycle");
const paypalAPI = require("../../helper/paypal");
const prettyDate = require("../../helper/prettyDate");
const email = require("../../helper/email");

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
  return require("../webhooks/paypal_webhook");
}

const PAGE = "/sites/account/subscription/restart/paypal";

// PayPal won't start a subscription in the past, and a start_time only a
// moment away can have passed by the time the customer approves
const MIN_DELAY_MS = 10 * 60 * 1000;

// How many replaced subscriptions are remembered, for the Payments page
const MAX_PREVIOUS = 10;

// How far past the date this page offers a subscription's start may be,
// for PayPal's rounding: any later and the customer moved it
const START_SLACK_MS = 60 * 60 * 1000;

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

// Whether the new subscription starts no later than this page offered: the
// old one's paid period's end, or now for an account whose period is over
function startsInTime(user, paypal, now) {
  const starts = Date.parse(paypal.start_time);
  if (!starts) return false;
  const offered = startFor(user, now) || now;
  return starts <= offered + START_SLACK_MS;
}

// How many sites the new subscription pays for: every site on the account
function quantityFor(user) {
  return Math.max(1, (user.blogs || []).length);
}

// When the new subscription starts: the end of the old one's paid period,
// or null to start now
function startFor(user, now) {
  const end = subscriptionLifecycle.paypalPeriodEndAtMs(user.paypal);
  return end && end > now + MIN_DELAY_MS ? end : null;
}

// The ids of the subscriptions this one replaces, oldest first: those already
// replaced, then the one being replaced now
function previousIds(user) {
  const ids = (user.paypalPrevious || []).slice();
  const current = user.paypal && user.paypal.id;
  if (current && !ids.includes(current)) ids.push(current);
  return ids.slice(-MAX_PREVIOUS);
}

RestartPaypal.get("/", function (req, res, next) {
  if (!canRestart(req.user)) return res.redirect("/sites/account");

  const planID = planFor(req.user);
  if (!planID) return next(new Error("PayPal isn't available right now"));

  const plan = plans.fromPaypal(planID);
  const quantity = quantityFor(req.user);
  const start = startFor(req.user, Date.now());

  res.render("dashboard/account/restart-paypal", {
    title: "Restart your subscription",
    breadcrumb: "Restart",
    paypal_client_id: config.paypal.client_id,
    paypal_currency: plan.currency.toUpperCase(),
    paypal_plan_id: planID,
    paypal_quantity: quantity,
    // PayPal's examples give whole seconds
    paypal_start_time: start
      ? new Date(start).toISOString().replace(/\.\d{3}Z$/, "Z")
      : "",
    paypal_custom_id: req.user.uid,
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

  // Only a live subscription on a plan Blot sells, as at sign-up, and one
  // this account's restart page created (custom_id), so a link can't attach
  // someone else's
  if (
    !paypal ||
    paypal.id !== id ||
    paypal.custom_id !== req.user.uid ||
    !["ACTIVE", "APPROVED"].includes(paypal.status) ||
    !plans.paypalPlanIdsForSignUp().includes(paypal.plan_id)
  ) {
    return res.message(
      PAGE,
      new Error("PayPal could not confirm your subscription. Please try again.")
    );
  }

  // Already linked: this page loaded again
  if (req.user.paypal && req.user.paypal.id === id)
    return res.message("/sites/account", "Restarted your subscription");

  // For fewer sites than the account has, or starting later than the old
  // subscription's paid period ends (the page edited): cancel it rather
  // than let it bill the wrong amount or reopen the account unpaid
  if (
    !(parseInt(paypal.quantity, 10) >= quantityFor(req.user)) ||
    !startsInTime(req.user, paypal, Date.now())
  ) {
    try {
      await cancel(id);
    } catch (err) {
      return next(err);
    }
    return res.message(
      PAGE,
      new Error("PayPal could not confirm your subscription. Please try again.")
    );
  }

  // A second subscription approved after the first was linked (two tabs, or
  // the back button): cancel it, or PayPal bills it with no account to show
  if (!canRestart(req.user)) {
    try {
      await cancel(id);
    } catch (err) {
      return next(err);
    }
    return res.message(
      "/sites/account",
      new Error(
        "You had already restarted your subscription, so PayPal cancelled the second one"
      )
    );
  }

  try {
    // Replaces the old subscription and its lookup key (models/user/set),
    // and refuses one another account already has. The old id is kept so its
    // payments still show on the Payments page.
    await User.set(req.user.uid, {
      paypal,
      paypalPrevious: previousIds(req.user),
    });
  } catch (err) {
    // Not saved, so don't leave it billing: the customer can try again
    try {
      await cancel(id);
    } catch (cancelErr) {
      console.error(
        "Could not cancel unsaved PayPal subscription",
        id,
        cancelErr
      );
    }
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

  email.PAYPAL_RESTART(req.user.uid);

  res.message("/sites/account", "Restarted your subscription");
});

// Cancels a new subscription this page created that the account can't use
async function cancel(id) {
  const response = await paypalAPI.request(
    "POST",
    paypalAPI.subscriptionPath(id, "cancel"),
    { reason: "Created twice when restarting" }
  );
  if (response.status !== 204)
    throw new Error("PayPal would not cancel subscription " + id);
}

module.exports = RestartPaypal;
module.exports.canRestart = canRestart;
module.exports.planFor = planFor;
module.exports.startFor = startFor;
module.exports.startsInTime = startsInTime;
