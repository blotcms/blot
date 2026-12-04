var Express = require("express");
var paypalAPI = require("helper/paypal");
var prettyDate = require("helper/prettyDate");
var prettyPrice = require("helper/prettyPrice");
var subscriptionLifecycle = require("models/user/subscriptionLifecycle");
var deletionDates = require("models/user/deletionDates");

// The overdue payment page for a PayPal customer behind on payments. Blot
// can only take the payment PayPal owes it through PayPal's capture API,
// which works on a suspended subscription: so an ACTIVE subscription still
// being retried is suspended first, the outstanding balance captured from
// the customer's PayPal account, and the subscription reactivated. Once
// PayPal shows the balance paid, updateSubscription reopens the account
// (dashboard/webhooks/paypal_webhook).
var PayPal = new Express.Router();

var PAGE = "/sites/account/pay-subscription";

function webhook() {
  // Required here: the webhook module loads models this router's parent
  // also loads, and only needs to be ready by the first request
  return require("dashboard/webhooks/paypal_webhook");
}

function applies(req) {
  return Boolean(
    req.user && req.user.usesPaypal && req.user.paypal && req.user.paypal.id
  );
}

// PayPal's money ({ value: "12.00", currency_code: "USD" }) for people to
// read, or null when there is none
function present(money) {
  if (!money || !money.currency_code) return null;

  var value = parseFloat(money.value);
  if (!(value > 0)) return null;

  var currency = money.currency_code.toLowerCase();
  var places = currency === "jpy" ? 0 : 2;

  return prettyPrice(Math.round(value * Math.pow(10, places)), currency);
}

async function call(method, id, action, body) {
  var response = await paypalAPI.request(
    method,
    paypalAPI.subscriptionPath(id, action),
    body
  );

  if (response.status < 200 || response.status >= 300) {
    var err = new Error(
      "PayPal " + (action || "lookup") + " failed: " + response.status
    );
    err.status = response.status;
    err.details = response.body;
    throw err;
  }

  return response.body;
}

PayPal.get("/", async function (req, res, next) {
  if (!applies(req)) return next();

  var id = req.user.paypal.id;
  var paypal;

  try {
    // Saves PayPal's latest view, reopening the account if it is paid
    paypal = await webhook().updateSubscription(id);
  } catch (err) {
    console.error("Could not refresh PayPal subscription", id, err);
    paypal = req.user.paypal;
  }

  var startedAt = subscriptionLifecycle.paypalOverdueStartedAtMs(paypal);

  if (!startedAt)
    return res.message(
      "/sites",
      "Thank you, your account is in good standing!"
    );

  var billing = paypal.billing_info || {};
  var failed = billing.last_failed_payment || {};
  var dates = deletionDates.overdue(startedAt);

  res.render("dashboard/account/pay-subscription-paypal", {
    title: "Restart subscription",
    amountDue: present(billing.outstanding_balance) || present(failed.amount),
    suspended: String(paypal.status).toUpperCase() === "SUSPENDED",
    retry:
      String(paypal.status).toUpperCase() === "ACTIVE" &&
      failed.next_payment_retry_time
        ? prettyDate(failed.next_payment_retry_time)
        : null,
    closes: dates.closes,
    deletion: dates.deletion,
    closed: Boolean(req.user.isDisabled),
  });
});

// Takes the outstanding balance from the customer's PayPal account
PayPal.post("/", async function (req, res, next) {
  if (!applies(req)) return next();

  var id = req.user.paypal.id;
  var paypal;

  try {
    paypal = await call("GET", id);
  } catch (err) {
    return next(err);
  }

  if (!subscriptionLifecycle.paypalOverdueStartedAtMs(paypal))
    return res.message(
      "/sites",
      "Thank you, your account is in good standing!"
    );

  var balance = (paypal.billing_info || {}).outstanding_balance;

  if (!balance || !(parseFloat(balance.value) > 0))
    return res.message(
      PAGE,
      new Error(
        "PayPal shows nothing to pay yet. Please try again later, or contact support."
      )
    );

  var suspendedHere = false;
  var captured = false;
  var failure = null;

  try {
    // PayPal captures an outstanding balance only from a suspended
    // subscription
    if (String(paypal.status).toUpperCase() === "ACTIVE") {
      await call("POST", id, "suspend", {
        reason: "Collecting the outstanding balance",
      });
      suspendedHere = true;
    }

    await call("POST", id, "capture", {
      note: "Outstanding balance for Blot",
      capture_type: "OUTSTANDING_BALANCE",
      amount: { value: balance.value, currency_code: balance.currency_code },
    });

    captured = true;
  } catch (err) {
    console.error("PayPal capture failed", id, err, err.details);
    failure = err;
  }

  // Reactivated once paid, or put back as it was if Blot suspended it and
  // the payment failed, so PayPal carries on retrying. A subscription PayPal
  // itself suspended stays suspended until it is paid.
  if (captured || suspendedHere) {
    try {
      await call("POST", id, "activate", {
        reason: captured
          ? "Outstanding balance paid"
          : "Payment failed, PayPal carries on retrying",
      });
    } catch (err) {
      console.error("PayPal activate failed", id, err, err.details);
      if (!failure) failure = err;
    }
  }

  try {
    paypal = await webhook().updateSubscription(id);
  } catch (err) {
    console.error("Could not refresh PayPal subscription", id, err);
  }

  if (!captured)
    return res.message(
      PAGE,
      new Error(
        "PayPal could not take the payment. Please check your payment method on PayPal, then try again."
      )
    );

  if (failure || subscriptionLifecycle.paypalOverdueStartedAtMs(paypal))
    return res.message(
      PAGE,
      "PayPal has taken your payment and is still processing it. Your account will reopen once it has."
    );

  res.message("/sites", "Payment received, thank you!");
});

module.exports = PayPal;
