const config = require("config");
const paypalAPI = require("helper/paypal");
const fetch = require("node-fetch");
const User = require("models/user");
const plans = require("models/plans");
const events = require("./events");
const express = require("express");
const paypal = new express.Router();

// Shown on the payment form (sign-up/index.js sends PayPal's errors there).
// One with a cause is a failure on Blot's or PayPal's side, which the error
// handler counts and emails (./events); the rest are the customer's to put
// right, and count as declined
function paypalError(message, cause) {
  const err = new Error(
    message || "PayPal could not confirm your subscription. Please try again.",
    cause ? { cause } : undefined
  );
  if (!cause) {
    err.expected = true;
    events.declined();
  }
  return err;
}

paypal.get("/", async (req, res, next) => {
  try {
    const { subscriptionID } = req.query;

    // Nothing was paid, so nothing is counted
    if (!subscriptionID) {
      const err = new Error(
        "PayPal could not confirm your subscription. Please try again."
      );
      err.expected = true;
      return next(err);
    }

    events.tried();

    const user = await User.getByPayPalSubscriptionId(subscriptionID);

    if (user && user.uid)
      return next(
        paypalError("That PayPal subscription already has a Blot account.")
      );

    const response = await fetch(
      `${config.paypal.api_base}/v1/billing/subscriptions/${encodeURIComponent(subscriptionID)}${paypalAPI.LOOKUP_QUERY}`,
      {
        headers: {
          "Content-Type": "application/json",
          "Accept-Language": "en_US",
          Authorization: `Basic ${Buffer.from(
            `${config.paypal.client_id}:${config.paypal.secret}`
          ).toString("base64")}`,
        },
      }
    );

    // A subscription PayPal doesn't know is the customer's; PayPal refusing
    // Blot's credentials, or failing, is a failure
    if (!response.ok) {
      return next(
        [400, 404, 422].includes(response.status)
          ? paypalError()
          : paypalError(
              null,
              new Error(
                "PayPal answered " + response.status + " for the subscription"
              )
            )
      );
    }

    const json = await response.json();

    // Only accept an active subscription on a plan Blot actually sells - a
    // cancelled, suspended or legacy-plan subscription id must not create an
    // account.
    const configuredPlans = plans.paypalPlanIdsForSignUp();
    if (!["ACTIVE", "APPROVED"].includes(json.status)) {
      return next(paypalError());
    }

    // The form only offers Blot's own plans, so another one is worth a look
    if (configuredPlans.length && !configuredPlans.includes(json.plan_id)) {
      return next(
        paypalError(
          null,
          new Error("PayPal subscription on another plan: " + json.plan_id)
        )
      );
    }

    if (!json.subscriber || !json.subscriber.email_address) {
      return next(
        paypalError(null, new Error("PayPal subscription has no email address"))
      );
    }

    req.session.paypal = json;
    req.session.email = json.subscriber.email_address;

    res.redirect(req.baseUrl.replace(/\/paypal$/, "") + "/create-account");
  } catch (err) {
    next(err);
  }
});

module.exports = paypal;
