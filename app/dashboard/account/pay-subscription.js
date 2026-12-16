const config = require("../../config");
const stripe = require("../../helper/stripe");
const User = require("../../models/user");
const prettyPrice = require("../../helper/prettyPrice");
const emailRecovered = require("../../models/user/emailRecovered");
const cardPayment = require("./util/cardPayment");
const syncPaymentMethods = require("../../models/user/syncPaymentMethods");
const markPaymentMethodExpiry = require("../../models/user/paymentMethodExpiry");
const Express = require("express");
const PaySubscription = new Express.Router();

// A PayPal customer behind on payments pays through PayPal instead
PaySubscription.use(require("./pay-subscription-paypal"));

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
  .get(loadSavedCard)
  .get(function (req, res) {
    res.render("dashboard/account/pay-subscription", {
      stripe_key: config.stripe.key,
      title: "Restart subscription",
    });
  })

  // The customer pays every outstanding invoice, either with the card
  // Stripe already has or with a new one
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
    const invoices = await stripe.client().invoices.list({
      customer: req.customer,
      limit: 100,
      expand: ["data.payments"],
    });

    res.locals.amountDue = 0;

    // A customer's invoices share the currency of their subscription
    let currency;

    for (const invoice of await stripe.owedInvoices(invoices.data)) {
      res.locals.amountDue += invoice.amount_due;
      currency = currency || invoice.currency;
    }

    if (!res.locals.amountDue) {
      return res.message(
        "/sites",
        "Thank you, your account is in good standing!"
      );
    }

    res.locals.amountDue = prettyPrice(res.locals.amountDue, currency);
  } catch (err) {
    return next(err);
  }

  next();
}

// The card Stripe charges for the subscription, from the copy of the
// customer's cards stored on the user, read from Stripe if there is none.
// A renewal waiting on 3D Secure is paid with it in one click: the card
// itself is fine, the bank only wants the customer to confirm.
async function loadSavedCard(req, res, next) {
  let cards = req.user.paymentMethods;

  try {
    if (!cards || !req.user.paymentMethodsSyncedAt)
      cards = await syncPaymentMethods(req.user);
  } catch (err) {
    // Without the card the page still offers the new-card form
    console.error("Failed to read payment methods", req.user.uid, err);
    return next();
  }

  markPaymentMethodExpiry(cards || []);

  const card = (cards || []).find(function (paymentMethod) {
    return paymentMethod.isDefault && !paymentMethod.isExpired;
  });

  if (card) res.locals.savedCard = { last4: card.last4 };

  next();
}

function formatStripeError(err, fallbackMessage) {
  if (!err) return err;

  let message =
    (err.raw && err.raw.message) ||
    err.message ||
    fallbackMessage ||
    "Stripe error";

  const declineCode =
    (err.raw && err.raw.decline_code) || err.decline_code || err.code;

  if (
    err.type === "StripeCardError" ||
    err.type === "card_error" ||
    declineCode === "card_declined"
  ) {
    message = "Stripe declined your payment method: " + message;
  }

  const formattedError = new Error(message);
  formattedError.cause = err;

  return formattedError;
}

// Pays what the customer owes with the card on file or a new card, or, when
// the bank asked for 3D Secure, carries on once confirm-payment.html posts
// the intent back. All three post to this page's own URL: load-user only
// lets an overdue account reach this exact path.
async function pay(req, res, next) {
  let intent;

  try {
    const returned = cardPayment.returnedIntent(req.body, "pi_");

    if (returned) {
      await cardPayment.returnedPaymentIntent(returned, req.customer);
      intent = await cardPayment.payUnpaidInvoices(req.customer);
    } else if (req.body && req.body.card === "saved") {
      // With no card given, Stripe charges the subscription's default
      intent = await cardPayment.payUnpaidInvoices(req.customer);
    } else {
      const paymentMethod = cardPayment.paymentMethodFrom(req.body);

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
    const subscription = await stripe.retrieveSubscription(
      req.user.subscription.customer,
      req.user.subscription.id
    );

    if (!subscription) return next(new Error("No subscription"));

    // Store previous subscription status before updating
    const previousSubscription = req.user.subscription || {};
    const previousStatus = previousSubscription.status;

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
