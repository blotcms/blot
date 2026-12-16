const Express = require("express");
const PaymentMethod = new Express.Router();
const User = require("../../models/user");
const syncPaymentMethods = require("../../models/user/syncPaymentMethods");
const stripeClients = require("../../helper/stripe");
const markPaymentMethodExpiry = require("../../models/user/paymentMethodExpiry");
const config = require("../../config");
const email = require("../../helper/email");
const cardPayment = require("./util/cardPayment");

const BRAND_NAMES = {
  visa: "Visa",
  mastercard: "Mastercard",
  amex: "American Express",
  discover: "Discover",
  diners: "Diners Club",
  jcb: "JCB",
  unionpay: "UnionPay",
};

function presentPaymentMethods(req, paymentMethods) {
  markPaymentMethodExpiry(paymentMethods);

  return paymentMethods.map(function (paymentMethod) {
    return Object.assign({}, paymentMethod, {
      brandPretty: BRAND_NAMES[paymentMethod.brand] || "Card",
      defaultUrl: req.baseUrl + "/" + paymentMethod.id + "/default",
      removeUrl: req.baseUrl + "/" + paymentMethod.id + "/remove",
    });
  });
}

// Shared with models/user/syncPaymentMethods so both this route and the
// cache-refresh helper always talk to the same (or, in tests, the same
// mocked) Stripe client.
const getStripeClient = syncPaymentMethods.getClient;

// This router is mounted at "/payment-method" under the subscription
// router; req.baseUrl inside it is therefore this page's own URL, not the
// subscription overview above it. Strip the mount segment to get back to
// the parent page.
function subscriptionUrl(req) {
  return req.baseUrl.replace(/\/payment-method$/, "") || "/";
}

// This page lets Stripe subscribers view, add, remove, and choose the
// default payment method Stripe uses to charge their subscription. PayPal
// subscribers are directed to manage their payment method on PayPal, since
// Blot does not control billing for PayPal subscriptions.
PaymentMethod.use(function (req, res, next) {
  if (req.user.usesPaypal) {
    // The list page explains where to go instead; every mutating
    // action (add/remove/set default) is simply unavailable.
    if (req.method === "GET") return next();
    return next(new Error("Manage your payment method on PayPal"));
  }

  // User has never had a Stripe subscription, so there's nothing here for
  // them to manage - send them back to the subscription overview rather
  // than back to this same page (which would just redirect forever).
  if (!req.user.subscription || !req.user.subscription.customer)
    return res.redirect(subscriptionUrl(req));

  next();
});

PaymentMethod.route("/")

  // The list renders from the copy of the cards stored on the user, which
  // every change made here refreshes, then refreshes that copy from Stripe
  // after responding, so a change made on Stripe shows up on the next view.
  // Only a user whose cards have never been read from Stripe waits for it.
  .get(async function (req, res, next) {
    if (req.user.usesPaypal) {
      return res.render("dashboard/account/payment-method", {
        breadcrumb: "Payment methods",
        title: "Payment methods",
        paypal: true,
      });
    }

    function render(paymentMethods) {
      res.render("dashboard/account/payment-method", {
        breadcrumb: "Payment methods",
        title: "Payment methods",
        addUrl: req.baseUrl + "/add",
        paymentMethods: presentPaymentMethods(req, paymentMethods),
        hasPaymentMethods: paymentMethods.length > 0,
      });
    }

    const stored = req.user.paymentMethods;

    const syncedAt = req.user.paymentMethodsSyncedAt;

    if (stored && syncedAt) {
      render(stored);
      // At most once a minute, so repeated views don't each call Stripe
      if (Date.now() - syncedAt < 60 * 1000) return;
      try {
        await syncPaymentMethods(req.user);
      } catch (err) {
        console.error("Failed to refresh payment methods", err);
      }
      return;
    }

    let paymentMethods;

    try {
      paymentMethods = await syncPaymentMethods(req.user);
    } catch (err) {
      return next(err);
    }

    render(paymentMethods);
  })

  // Stripe.js has already turned the new card into a PaymentMethod (see
  // account-card-form.js). A SetupIntent saves it to the customer for
  // future renewals, with 3D Secure when the bank wants it: then
  // confirm-payment.html runs the check and posts the SetupIntent back here.
  .post(async function (req, res, next) {
    const customer = req.user.subscription.customer;

    try {
      const returned = cardPayment.returnedIntent(req.body, "seti_");

      if (returned) {
        req.newPaymentMethodId = await cardPayment.returnedSetupIntent(
          returned,
          customer
        );
        return next();
      }

      // Record this before saving it: if that fails because the customer
      // no longer exists, the recovery middleware below still needs it
      req.newPaymentMethodId = cardPayment.paymentMethodFrom(req.body);

      const intent = await cardPayment.setupCard(
        customer,
        req.newPaymentMethodId
      );

      if (intent)
        return cardPayment.confirm(res, intent, { action: req.originalUrl });
    } catch (err) {
      return next(err);
    }

    next();
  })

  // Somehow the Stripe customer this Blot account points at no longer
  // exists. Recreate a customer and subscription, without charging them
  // right now, mirroring the recovery the old card-update flow performed.
  // The PaymentMethod Stripe.js made is still valid and unattached, so we
  // attach it to the new customer.
  // Only enter this path for a confirmed missing *customer* - any other
  // error (a transient network blip, say) must not be reinterpreted as
  // "recreate the customer", or we'd risk creating a second, duplicate
  // subscription while the original one is still perfectly billable.
  .post(async function (err, req, res, next) {
    if (err.code !== "resource_missing" || err.param !== "customer")
      return next(err);
    if (!req.newPaymentMethodId) return next(err);

    const stripe = getStripeClient();

    try {
      const customer = await stripe.customers.create({
        payment_method: req.newPaymentMethodId,
        invoice_settings: { default_payment_method: req.newPaymentMethodId },
        email: req.user.email,
        description: "Blot subscription",
      });

      // Started at no sites, so nothing is charged now, then raised to the
      // sites they have without proration. Classic billing mode, like
      // every subscription Blot has made so far (see cardPayment).
      // The same price, in the same currency: on a multi-currency Price,
      // Stripe charges USD unless told otherwise
      const previousItem = stripeClients.item(req.user.subscription);
      const params = {
        customer: customer.id,
        items: [
          {
            price:
              (previousItem && previousItem.price && previousItem.price.id) ||
              (req.user.subscription.plan && req.user.subscription.plan.id),
            quantity: 0,
          },
        ],
        default_payment_method: req.newPaymentMethodId,
        billing_mode: { type: "classic" },
      };

      if (req.user.subscription.currency)
        params.currency = req.user.subscription.currency;

      const subscription = await stripe.subscriptions.create(params);

      const updatedSubscription = await stripe.subscriptions.update(
        subscription.id,
        {
          ...stripeClients.itemChange(subscription, {
            quantity: req.user.blogs.length || 1,
          }),
          proration_behavior: "none",
          expand: stripeClients.STORED_EXPAND,
        }
      );

      await User.set(req.user.uid, { subscription: updatedSubscription });
    } catch (err) {
      return next(err);
    }

    email.UPDATE_BILLING(req.user.uid);
    res.message(req.baseUrl, "Your payment method was added");
  })

  // If this is the customer's only payment method, make it the default so
  // it actually gets used to charge the subscription.
  .post(async function (req, res, next) {
    const stripe = getStripeClient();

    try {
      const paymentMethods = await syncPaymentMethods(req.user);

      const alreadyHasDefault = paymentMethods.some(function (pm) {
        return pm.isDefault && pm.id !== req.newPaymentMethodId;
      });

      if (!alreadyHasDefault) {
        await makeDefault(stripe, req.user, { id: req.newPaymentMethodId });
        await syncPaymentMethods(req.user);
      }
    } catch (err) {
      return next(err);
    }

    email.UPDATE_BILLING(req.user.uid);
    res.message(req.baseUrl, "Your payment method was added");
  });

// Only this page loads Stripe.js, for the card form
PaymentMethod.route("/add").get(function (req, res) {
  if (req.user.usesPaypal) return res.redirect(req.baseUrl);

  res.render("dashboard/account/payment-method-add", {
    stripe_key: config.stripe.key,
    breadcrumb: "Add payment method",
    title: "Add payment method",
    paymentMethodsUrl: req.baseUrl,
  });
});

PaymentMethod.route("/:id/default").post(async function (req, res, next) {
  const stripe = getStripeClient();
  if (!stripe) return next(new Error("Stripe is not configured"));

  try {
    const { paymentMethod } = await findOwnedPaymentMethod(
      req.user,
      req.params.id
    );

    if (!paymentMethod) return next(new Error("Payment method not found"));

    if (paymentMethod.isDefault)
      return res.message(
        req.baseUrl,
        "That's already your default payment method"
      );

    await makeDefault(stripe, req.user, paymentMethod);
    await syncPaymentMethods(req.user);
  } catch (err) {
    return next(err);
  }

  res.message(req.baseUrl, "Updated your default payment method");
});

PaymentMethod.route("/:id/remove").post(async function (req, res, next) {
  const stripe = getStripeClient();
  if (!stripe) return next(new Error("Stripe is not configured"));

  try {
    const { paymentMethod, paymentMethods } = await findOwnedPaymentMethod(
      req.user,
      req.params.id
    );

    if (!paymentMethod) return next(new Error("Payment method not found"));

    // Best practice: a default payment method can't be removed directly -
    // the customer has to choose a different default first. When it's also
    // their only payment method, removing it would leave nothing on file
    // to charge their subscription, so we're explicit about that instead.
    if (paymentMethod.isDefault) {
      return next(
        new Error(
          paymentMethods.length <= 1
            ? "This is your only payment method. Removing it would cancel your subscription - add another payment method first, or cancel your subscription instead."
            : "Your default payment method can't be removed. Set a different payment method as default first."
        )
      );
    }

    if (paymentMethod.isLegacy) {
      await stripe.customers.deleteSource(
        req.user.subscription.customer,
        paymentMethod.id
      );
    } else {
      await stripe.paymentMethods.detach(paymentMethod.id);
    }

    await syncPaymentMethods(req.user);
  } catch (err) {
    return next(err);
  }

  res.message(req.baseUrl, "Removed your payment method");
});

// We only ever act on a payment method we've just fetched from Stripe for
// this user's own customer id - this stops one user from acting on another
// user's payment method by guessing an id in the URL. Resolves to
// { paymentMethod, paymentMethods }, paymentMethod null when it isn't theirs.
async function findOwnedPaymentMethod(user, id) {
  const paymentMethods = await syncPaymentMethods(user);
  const match = paymentMethods.find(function (pm) {
    return pm.id === id;
  });

  return { paymentMethod: match || null, paymentMethods };
}

async function makeDefault(stripe, user, paymentMethod) {
  // A legacy Card is set as the default via default_source, not
  // invoice_settings.default_payment_method. But default_payment_method
  // outranks default_source at both the subscription and customer level
  // (see syncPaymentMethods' precedence), so simply setting default_source
  // isn't enough if a default_payment_method is already set somewhere -
  // that would keep winning and Stripe would keep charging it instead.
  // Clear it (an empty string unsets a Stripe field) at both levels while
  // setting the legacy card as the default_source at both levels.
  if (paymentMethod.isLegacy) {
    await stripe.customers.update(user.subscription.customer, {
      default_source: paymentMethod.id,
      invoice_settings: { default_payment_method: "" },
    });

    if (!user.subscription.id) return;

    await stripe.subscriptions.update(user.subscription.id, {
      default_source: paymentMethod.id,
      default_payment_method: "",
    });
    return;
  }

  await stripe.customers.update(user.subscription.customer, {
    invoice_settings: { default_payment_method: paymentMethod.id },
  });

  if (!user.subscription.id) return;

  await stripe.subscriptions.update(user.subscription.id, {
    default_payment_method: paymentMethod.id,
  });
}

// Handle our own POST errors rather than letting them bubble up to the
// generic Account error handler: that redirects to req.baseUrl + req.path,
// which for our /:id/default and /:id/remove actions is a POST-only URL
// with no GET handler, so it would 404 instead of showing the flash
// message. Redirecting to req.baseUrl (this page) always works. GET errors
// (e.g. Stripe being unreachable on page load) still render the normal
// dashboard error page.
PaymentMethod.use(function (err, req, res, next) {
  if (req.method === "GET") return next(err);
  // A card that couldn't be added goes back to the form
  const page = req.path === "/" ? req.baseUrl + "/add" : req.baseUrl;
  res.message(page, err);
});

module.exports = PaymentMethod;

module.exports._setStripeClient = syncPaymentMethods._setStripeClient;
module.exports._resetStripeClient = syncPaymentMethods._resetStripeClient;
