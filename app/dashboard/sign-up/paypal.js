const config = require("../../config");
const paypalAPI = require("../../helper/paypal");
const fetch = require("node-fetch");
const User = require("../../models/user");
const plans = require("../../models/plans");
const express = require("express");
const paypal = new express.Router();

// Shown on the payment form (sign-up/index.js sends PayPal's errors there)
function paypalError(message) {
  return new Error(
    message || "PayPal could not confirm your subscription. Please try again."
  );
}

paypal.get("/", async (req, res, next) => {
  try {
    const { subscriptionID } = req.query;

    if (!subscriptionID) {
      return next(paypalError());
    }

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

    if (!response.ok) {
      return next(paypalError());
    }

    const json = await response.json();

    // Only accept an active subscription on a plan Blot actually sells - a
    // cancelled, suspended or legacy-plan subscription id must not create an
    // account.
    const configuredPlans = plans.paypalPlanIdsForSignUp();
    if (
      !["ACTIVE", "APPROVED"].includes(json.status) ||
      (configuredPlans.length && !configuredPlans.includes(json.plan_id))
    ) {
      return next(paypalError());
    }

    if (!json.subscriber || !json.subscriber.email_address) {
      return next(paypalError());
    }

    req.session.paypal = json;
    req.session.email = json.subscriber.email_address;

    res.redirect(req.baseUrl.replace(/\/paypal$/, "") + "/create-account");
  } catch (err) {
    next(err);
  }
});

module.exports = paypal;
