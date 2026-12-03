var config = require("config");
var stripe = require("stripe")(config.stripe.secret);
var User = require("models/user");
var prettyPrice = require("helper/prettyPrice");
var emailRecovered = require("models/user/emailRecovered");
var cardPayment = require("./util/cardPayment");
var Express = require("express");
var PaySubscription = new Express.Router();

PaySubscription.route("/")

  // First, make sure the customer has a subscription
  // through Stripe, then fetch its latest state. We
  // typically recieve the latest version of a subscription
  // through Stripe's webhooks – this is just a double-check.
  .all(checkCustomer)
  .all(updateSubscription)

  // We want to tell the user how much they will have to pay to
  // re-open their account, so work that out before rendering
  // the payment form on the dashboard.
  .get(listUnpaidInvoices)
  .get(function (req, res) {
    res.render("dashboard/account/pay-subscription", {
      stripe_key: config.stripe.key,
      title: "Restart subscription",
    });
  })

  // The user must submit a valid card to restart their account
  // Then we pay every outstanding invoice with it.
  .post(pay)
  .post(updateSubscription)
  .post(function (req, res) {
    res.message("/sites", "Payment recieved, thank you!");
  });

function checkCustomer(req, res, next) {
  req.customer = req.user.subscription && req.user.subscription.customer;
  req.subscription = req.user.subscription && req.user.subscription.id;

  if (!req.customer) {
    return res.message("/sites", "You are not a customer!");
  }

  if (!req.subscription) {
    return res.message("/sites", "You need to have a subscription!");
  }

  next();
}

async function listUnpaidInvoices(req, res, next) {
  try {
    const invoices = await stripe.invoices.list({ customer: req.customer });

    res.locals.amountDue = 0;

    invoices.data.forEach(function (invoice) {
      if (invoice.paid === false) res.locals.amountDue += invoice.amount_due;
    });

    if (!res.locals.amountDue) {
      return res.message(
        "/sites",
        "Thank you, your account is in good standing!"
      );
    }

    res.locals.amountDue = prettyPrice(res.locals.amountDue);
  } catch (err) {
    return next(err);
  }

  next();
}

function formatStripeError(err, fallbackMessage) {
  if (!err) return err;

  var message =
    (err.raw && err.raw.message) ||
    err.message ||
    fallbackMessage ||
    "Stripe error";

  var declineCode =
    (err.raw && err.raw.decline_code) || err.decline_code || err.code;

  if (
    err.type === "StripeCardError" ||
    err.type === "card_error" ||
    declineCode === "card_declined"
  ) {
    message = "Stripe declined your payment method: " + message;
  }

  var formattedError = new Error(message);
  formattedError.cause = err;

  return formattedError;
}

// Pays what the customer owes with a new card, or, when the bank asked for
// 3D Secure, carries on once confirm-payment.html posts the intent back.
// Both post to this page's own URL: load-user only lets an overdue account
// reach this exact path.
async function pay(req, res, next) {
  var intent;

  try {
    var returned = cardPayment.returnedIntent(req.body, "pi_");

    if (returned) {
      await cardPayment.returnedPaymentIntent(returned, req.customer);
      intent = await cardPayment.payUnpaidInvoices(req.customer);
    } else {
      var paymentMethod = cardPayment.paymentMethodFrom(req.body);

      await cardPayment.attachAsDefault(
        req.customer,
        paymentMethod,
        req.subscription
      );

      intent = await cardPayment.payUnpaidInvoices(req.customer, paymentMethod);
    }
  } catch (err) {
    return next(formatStripeError(err, "Unable to pay outstanding invoices."));
  }

  if (intent)
    return cardPayment.confirm(res, intent, { action: req.originalUrl });

  next();
}

async function updateSubscription(req, res, next) {
  try {
    const subscription = await stripe.customers.retrieveSubscription(
      req.user.subscription.customer,
      req.user.subscription.id
    );

    if (!subscription) return next(new Error("No subscription"));

    // Store previous subscription status before updating
    var previousSubscription = req.user.subscription || {};
    var previousStatus = previousSubscription.status;

    await User.set(req.user.uid, { subscription: subscription });

    // Send recovery email if subscription was recovered
    if (
      subscription.status === "active" &&
      (previousStatus === "past_due" || previousStatus === "unpaid")
    ) {
      await emailRecovered(req.user.uid, subscription.id);
    }
  } catch (err) {
    return next(err);
  }

  next();
}

module.exports = PaySubscription;
