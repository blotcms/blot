const express = require("express");
const paypalAPI = require("../../helper/paypal");
const paypal = new express.Router();
const parser = require("../../helper/bodyParser");
const User = require("../../models/user");
const config = require("../../config");
const clfdate = require("../../helper/clfdate");
const email = require("../../helper/email");
const client = require("../../models/client");
const key = require("../../models/user/key");
const subscriptionLifecycle = require("../../models/user/subscriptionLifecycle");
const paypalOverdue = require("../../models/user/paypalOverdue");
const paypalCapture = require("../../models/user/paypalCapture");

const SUBSCRIPTION_EVENTS = [
  "BILLING.SUBSCRIPTION.CANCELLED",
  "BILLING.SUBSCRIPTION.SUSPENDED",
  "BILLING.SUBSCRIPTION.EXPIRED",
  "BILLING.SUBSCRIPTION.ACTIVATED",
  "BILLING.SUBSCRIPTION.RE-ACTIVATED",
  "BILLING.SUBSCRIPTION.UPDATED",
  "BILLING.SUBSCRIPTION.CREATED",
  "BILLING.SUBSCRIPTION.PAYMENT.FAILED",
];

// A payment on a subscription, whose resource is the sale: the subscription
// is its billing_agreement_id. A completed one can settle a missed payment,
// a denied one can be a missed payment.
const SALE_EVENTS = ["PAYMENT.SALE.COMPLETED", "PAYMENT.SALE.DENIED"];

const CANCEL_EMAIL_TTL_SECONDS = 90 * 24 * 60 * 60;

const prefix = () => `${clfdate()} PayPal Webhook:`;

async function fetchJSON(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    if (!response.ok)
      throw new Error(`PayPal returned HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

// Verify an incoming PayPal webhook via PayPal's verify-webhook-signature API.
// Returns true when verification succeeds - or when no webhook id is configured,
// in which case verification is skipped and the previous behaviour preserved,
// so this is safe to deploy before BLOT_PAYPAL_WEBHOOK_ID is set.
const verifyPayPalWebhook = async (req) => {
  const webhookId = config.paypal.webhook_id;

  if (!webhookId) {
    console.warn(
      prefix(),
      "signature NOT verified - set BLOT_PAYPAL_WEBHOOK_ID to enable"
    );
    return true;
  }

  const json = await fetchJSON(
    `${config.paypal.api_base}/v1/notifications/verify-webhook-signature`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${Buffer.from(
          `${config.paypal.client_id}:${config.paypal.secret}`
        ).toString("base64")}`,
      },
      body: JSON.stringify({
        auth_algo: req.headers["paypal-auth-algo"],
        cert_url: req.headers["paypal-cert-url"],
        transmission_id: req.headers["paypal-transmission-id"],
        transmission_sig: req.headers["paypal-transmission-sig"],
        transmission_time: req.headers["paypal-transmission-time"],
        webhook_id: webhookId,
        webhook_event: req.body,
      }),
    }
  );

  return json.verification_status === "SUCCESS";
};

paypal.post("/", parser.json(), async (req, res) => {
  // Verify the webhook signature when a webhook id is configured (see above).
  try {
    const verified = await verifyPayPalWebhook(req);
    if (!verified) {
      console.log(prefix(), "signature verification failed");
      return res.status(400).send("Invalid signature");
    }
  } catch (err) {
    console.log(prefix(), "signature verification error", err);
    return res.sendStatus(503);
  }

  const eventType = req.body && req.body.event_type;
  // resource.id used to be read unconditionally, which threw - and crashed the
  // process via an unhandled rejection - on any request without a resource.
  const subscriptionID = req.body && req.body.resource && req.body.resource.id;

  // if the webhook is for a subscription-related event, update the subscription
  if (SUBSCRIPTION_EVENTS.includes(eventType)) {
    if (typeof subscriptionID !== "string" || !subscriptionID) {
      console.log(prefix(), "missing resource.id for", eventType);
      return res.sendStatus(400);
    }

    console.log(prefix(), eventType, subscriptionID);

    try {
      await updateSubscription(subscriptionID);
      console.log(prefix(), "Updated subscription successfully");
    } catch (err) {
      console.log(prefix(), err);
      return res.sendStatus(503);
    }
  } else if (SALE_EVENTS.includes(eventType)) {
    const agreementID =
      req.body.resource && req.body.resource.billing_agreement_id;

    // A sale that isn't a subscription payment has nothing to update
    if (typeof agreementID !== "string" || !agreementID) {
      console.log(prefix(), eventType, "without a subscription, ignored");
      return res.status(200).send("OK");
    }

    console.log(prefix(), eventType, agreementID);

    try {
      if (!(await User.getByPayPalSubscriptionId(agreementID))) {
        console.log(prefix(), "No user with subscription", agreementID);
        return res.status(200).send("OK");
      }

      await updateSubscription(agreementID);
      console.log(prefix(), "Updated subscription successfully");
    } catch (err) {
      console.log(prefix(), err);
      return res.sendStatus(503);
    }
  } else {
    console.log(prefix(), "Unhandled event", req.body);
  }

  res.status(200).send("OK");
});

const updateSubscription = async (subscriptionID) => {
  const user = await User.getByPayPalSubscriptionId(subscriptionID);
  if (!user) {
    throw new Error(
      "No user associated with subscription ID " + subscriptionID
    );
  }

  const paypal = await fetchJSON(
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

  if (
    !paypal ||
    paypal.id !== subscriptionID ||
    typeof paypal.status !== "string"
  ) {
    throw new Error("Invalid PayPal subscription response");
  }

  const previousStatus = user.paypal && user.paypal.status;
  const becameCancelled =
    paypal.status === "CANCELLED" && previousStatus !== "CANCELLED";

  const updates = { paypal };
  // Preserve deliberate per-blog availability when the account is unchanged.
  // The model saves the account flag last to keep failures retryable.
  // An account Blot closed for missed payments reopens only once PayPal
  // shows them paid, not merely ACTIVE: PayPal keeps a subscription ACTIVE
  // through its first failed payments.
  const behind = subscriptionLifecycle.paypalOverdueStartedAtMs(paypal);

  // Suspended with nothing owed looks suspended by hand, which closes the
  // account, unless Blot took the balance and PayPal would not reactivate
  // it (models/user/paypalCapture)
  const shouldDisable =
    subscriptionLifecycle.shouldDisableFromPaypalSubscription(paypal) &&
    !(
      paypal.status === "SUSPENDED" &&
      !behind &&
      (await paypalCapture.awaitingActivation(user.uid, subscriptionID))
    );

  // Paid up: the next missed payment is a new one, and a capture waiting
  // for reactivation is done
  if (!behind) await paypalOverdue.endEpisode(user.uid, subscriptionID);
  if (paypal.status === "ACTIVE")
    await paypalCapture.activated(user.uid, subscriptionID);
  const shouldEnable = paypal.status === "ACTIVE" && user.isDisabled && !behind;

  if (shouldDisable && !user.isDisabled) await User.disable(user, updates);
  else if (shouldEnable) await User.enable(user, updates);
  else await User.set(user.uid, updates);

  // CLOSED says the account is now closed. PayPal CANCELLED still leaves
  // access in place until the paid period ends, so send it only with the
  // disable, and only after that write succeeds. A failed write returns
  // 503 and PayPal retries; emailing before the save would resend.
  // A cancellation that closes nothing gets the cancellation email instead,
  // claimed in Redis so a retry or a concurrent caller sends it only once.
  try {
    if (shouldDisable && !user.isDisabled && paypal.status === "CANCELLED")
      email.CLOSED(user.uid);
    else if (becameCancelled && user.isDisabled)
      email.ALREADY_CANCELLED(user.uid);
    else if (!shouldDisable && paypal.status === "CANCELLED") {
      const claimKey = key.paypalCancelEmail(user.uid, subscriptionID);

      // A failed send releases its claim and leaves this marker; GETDEL
      // hands that retry to exactly one caller, and never touches a
      // live claim.
      const failedKey = claimKey + ":failed";
      const retry = !becameCancelled && Boolean(await client.getDel(failedKey));

      if (
        (becameCancelled || retry) &&
        (await client.set(claimKey, "1", {
          NX: true,
          EX: CANCEL_EMAIL_TTL_SECONDS,
        }))
      ) {
        const send = subscriptionLifecycle.isFirstPeriod({ paypal })
          ? email.CANCELLED_FIRST_PERIOD
          : email.CANCELLED;

        // Not awaited, so the webhook answers without waiting on Mailgun
        send(user.uid, {}).catch((sendErr) => {
          console.log(prefix(), "cancellation email failed", sendErr);
          client
            .multi()
            .del(claimKey)
            .set(failedKey, "1", { EX: CANCEL_EMAIL_TTL_SECONDS })
            .exec()
            .catch(() => {});
        });
      }
    }
  } catch (emailErr) {
    // The save succeeded, so don't fail the webhook over a missed email.
    console.log(prefix(), "cancellation email error", emailErr);
  }

  // A missed payment: tell the customer, once for this missed payment
  // however many times PayPal retries it or this webhook, and with the
  // same grace period as a card. The daily lifecycle run sends it if this
  // fails.
  if (behind) {
    try {
      await paypalOverdue.sendFirst(Object.assign({}, user, { paypal }));
    } catch (emailErr) {
      console.log(prefix(), "overdue email error", emailErr);
    }
  }

  return paypal;
};

paypal.updateSubscription = updateSubscription;

module.exports = paypal;
