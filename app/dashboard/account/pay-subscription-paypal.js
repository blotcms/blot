var Express = require("express");
var prettyDate = require("../../helper/prettyDate");
var prettyPrice = require("../../helper/prettyPrice");
var subscriptionLifecycle = require("../../models/user/subscriptionLifecycle");
var deletionDates = require("../../models/user/deletionDates");
var paypalCapture = require("../../models/user/paypalCapture");
var paypalOverdue = require("../../models/user/paypalOverdue");

// The overdue payment page for a PayPal customer behind on payments. Blot
// can only take the payment PayPal owes it through PayPal's capture API,
// which works on a suspended subscription: so an ACTIVE subscription still
// being retried is suspended first, the outstanding balance captured from
// the customer's PayPal account, and the subscription reactivated
// (models/user/paypalCapture). Once PayPal shows the balance paid,
// updateSubscription reopens the account (dashboard/webhooks/paypal_webhook).
var PayPal = new Express.Router();

var PAGE = "/sites/account/pay-subscription";

function webhook() {
  // Required here: the webhook module loads models this router's parent
  // also loads, and only needs to be ready by the first request
  return require("../webhooks/paypal_webhook");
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

var GOOD_STANDING = "Thank you, your account is in good standing!";

// What the customer is told after each outcome of paypalCapture.pay, as
// [page, message, isError]
var OUTCOMES = {
  current: ["/sites", GOOD_STANDING, false],
  "no-balance": [
    PAGE,
    "PayPal shows nothing to pay yet. Please try again later, or contact support.",
    true,
  ],
  busy: [
    PAGE,
    "Your payment is already being processed. Please wait a minute, then reload this page.",
    true,
  ],
  pending: [
    PAGE,
    "PayPal shows a payment on your subscription that is still pending. Your account will reopen once PayPal completes it, so please don't pay again.",
    false,
  ],
  declined: [
    PAGE,
    "PayPal could not take the payment. Please check your payment method on PayPal, then try again.",
    true,
  ],
  unconfirmed: [
    PAGE,
    "PayPal didn't confirm whether it took the payment. Please wait a few minutes, then reload this page before trying again: paying again won't charge you twice.",
    true,
  ],
  stuck: [
    PAGE,
    "Something went wrong: PayPal took your payment but would not restart your subscription. Blot has been told and will sort it out, so please don't pay again.",
    true,
  ],
};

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

  if (!startedAt) return res.message("/sites", GOOD_STANDING);

  // The first missed payment of this episode, as the emails gave it
  try {
    startedAt = await paypalOverdue.episodeStart(
      req.user.uid,
      {
        subscriptionID: id,
        startedAt: startedAt,
        paidAt: paypalOverdue.lastPaidAt(paypal),
      },
      false
    );
  } catch (err) {
    return next(err);
  }

  var billing = paypal.billing_info || {};
  var failed = billing.last_failed_payment || {};
  var status = String(paypal.status).toUpperCase();

  var dates;

  try {
    // The date a deletion warning gave, once the customer has had one
    dates = await deletionDates.overdueFor(req.user, startedAt);
  } catch (err) {
    return next(err);
  }

  res.render("dashboard/account/pay-subscription-paypal", {
    title: "Restart subscription",
    amountDue: present(billing.outstanding_balance) || present(failed.amount),
    suspended: status === "SUSPENDED",
    retry:
      status === "ACTIVE" && failed.next_payment_retry_time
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
  var result;

  try {
    result = await paypalCapture.pay(req.user);
  } catch (err) {
    return next(err);
  }

  var paypal = null;

  if (result.outcome !== "busy") {
    try {
      paypal = await webhook().updateSubscription(id);
    } catch (err) {
      console.error("Could not refresh PayPal subscription", id, err);
    }
  }

  if (result.outcome === "paid") {
    if (paypal && !subscriptionLifecycle.paypalOverdueStartedAtMs(paypal))
      return res.message("/sites", "Payment received, thank you!");

    return res.message(
      PAGE,
      "PayPal has taken your payment and is still processing it. Your account will reopen once it has."
    );
  }

  var shown = OUTCOMES[result.outcome];

  if (!shown) return next(new Error("Unknown outcome " + result.outcome));

  res.message(shown[0], shown[2] ? new Error(shown[1]) : shown[1]);
});

module.exports = PayPal;
