const Express = require("express");
const { LRUCache } = require("lru-cache");
const Subscription = new Express.Router();
const User = require("../../models/user");
const config = require("../../config");
const stripe = require("../../helper/stripe");
const email = require("../../helper/email");
const subscriptionLifecycle = require("../../models/user/subscriptionLifecycle");
const prettyPrice = require("../../helper/prettyPrice");
const prettyDate = require("../../helper/prettyDate");
const checkStripeSubscription = require("./util/stripeSubscription");
const cardPayment = require("./util/cardPayment");
const applyCredit = require("./util/applyCredit");
const plans = require("../../models/plans");
const restartPaypal = require("./restart-paypal");

Subscription.route("/").get(function (req, res) {
  res.redirect("/sites/account");
});

Subscription.use("/delete", require("./delete"));

Subscription.use("/payment-method", require("./payment-method"));

Subscription.route("/cancel")

  .all(requireSubscription)

  .get(async function (req, res) {
    // The account closes when the paid period ends and is deleted a month
    // later (subscriptionLifecycle.deletionDue). With the renewal unpaid
    // nothing is paid for, so it closes at once (cancelStripeSubscription).
    let unpaid = false;

    if (!req.user.usesPaypal) {
      let open = [];

      // The page still loads without Stripe, going by the status alone
      try {
        open = await cachedOpenInvoices(req.user.subscription);
      } catch (err) {
        console.log("Cancel: could not list open invoices", err);
      }

      unpaid = unpaidRenewal(req.user.subscription, open);
    }

    let periodEnd = unpaid
      ? null
      : req.user.usesPaypal
        ? subscriptionLifecycle.paypalPeriodEndAtMs(req.user.paypal)
        : subscriptionLifecycle.stripePeriodEndAtMs(req.user.subscription);

    periodEnd = Math.max(periodEnd || 0, Date.now());

    res.render("dashboard/account/cancel", {
      closes: prettyDate(periodEnd),
      deletion: prettyDate(periodEnd + subscriptionLifecycle.ONE_MONTH_MS),
      unpaid: unpaid,
      title: "Cancel your subscription",
      // Only an ACTIVE PayPal subscription is cancelled at PayPal
      paypal: req.user.paypal && req.user.paypal.status === "ACTIVE",
    });
  })

  .post(
    cancelStripeSubscription,
    cancelPaypalSubscription,
    function (req, res) {
      // PayPal's cancellation email is sent by updateSubscription, once,
      // however many times PayPal's webhook also reports the cancellation.
      if (req.cancelledStripe) {
        if (subscriptionLifecycle.isFirstPeriod(req.user)) {
          email.CANCELLED_FIRST_PERIOD(req.user.uid);
        } else {
          email.CANCELLED(req.user.uid);
        }
      }

      res.message(req.baseUrl, "Your subscription has been cancelled");
    }
  );

Subscription.route("/billing-interval")

  .all(requireSubscription)

  .all(retrieveSubscription)

  .all(determineNewPlan)

  .get(function (req, res) {
    let credit;
    let charge;
    let proration;
    // What switching costs today, before any credit
    let cost = 0;
    const now = Date.now() / 1000;
    const monthly =
      req.user.subscription &&
      req.user.subscription.plan &&
      req.user.subscription.plan.interval === "month";

    // Both amounts in the subscription's own currency, from the price list
    // or the Price, never the Price's USD amount
    const currency = req.current_plan.currency;
    const current_amount = req.current_plan.amount;
    const new_plan_amount_integer = req.new_plan.amount;
    const new_amount = prettyPrice(
      new_plan_amount_integer * req.user.subscription.quantity,
      currency
    );
    const percentage =
      (req.user.subscription.current_period_end - now) /
      (req.user.subscription.current_period_end -
        req.user.subscription.current_period_start);

    if (monthly) {
      cost = Math.round(
        new_plan_amount_integer * req.user.subscription.quantity -
          percentage * current_amount * req.user.subscription.quantity
      );
      proration = prettyPrice(cost, currency);
    } else {
      // What is left of the paid year, less the first month. Close to the
      // renewal the month costs more than what is left, and Stripe charges
      // the difference.
      const difference = Math.round(
        percentage * current_amount * req.user.subscription.quantity -
          new_plan_amount_integer * req.user.subscription.quantity
      );

      if (difference < 0) {
        cost = -difference;
        charge = prettyPrice(cost, currency);
      } else if (difference > 0) {
        credit = prettyPrice(difference, currency);
      }
    }

    res.render("dashboard/account/billing-interval", {
      title: "Switch your subscription interval",
      proration: proration,
      credit: credit,
      charge: charge,
      switchCredit:
        cost > 0 && applyCredit(req.customerBalance, cost, currency),
      monthly: monthly,
      new_amount: new_amount,
    });
  })

  .post(async function (req, res, next) {
    let subscription;

    try {
      subscription = await stripe
        .client()
        .subscriptions.update(req.user.subscription.id, {
          ...stripe.itemChange(req.user.subscription, {
            plan: req.new_plan_id,
            quantity: req.user.subscription.quantity,
          }),
          cancel_at_period_end: false,
          proration_behavior: "create_prorations",
          expand: stripe.STORED_EXPAND,
        });

      if (!subscription) {
        return next(new Error("No subscription"));
      }

      await User.set(req.user.uid, { subscription: subscription });
    } catch (err) {
      return next(err);
    }

    email.BILLING_INTERVAL(req.user.uid);
    res.message(
      req.baseUrl,
      "You are now billed once a " +
        (req.new_plan.interval === "month" ? "month" : "year")
    );
  });

Subscription.route("/create")

  .all(requireLackOfSubscription)

  .get(function (req, res) {
    const plan = plans.current("month");
    res.locals.price = plans.format(
      plan.amount * req.user.blogs.length,
      plan.currency
    );
    res.locals.interval = plan.interval;
    res.locals.stripe_key = config.stripe.key;
    res.render("dashboard/account/create-subscription", {
      title: "Create subscription",
      breadcrumb: "Create subscription",
    });
  })

  .post(createStripeSubscription, function (req, res) {
    email.CREATED_BLOG(req.user.uid);
    res.message(req.baseUrl, "You created a subscription");
  });

// A cancelled PayPal subscription restarts as a new one, on PayPal
Subscription.use("/restart/paypal", restartPaypal);

Subscription.route("/restart")

  .all(retrieveSubscription)

  .all(requireCancelledSubscription)

  // A subscription Stripe has ended can't be resumed, only started again,
  // as when a closed account restarts
  .all(function (req, res, next) {
    if (req.user.subscription.status === "canceled")
      return res.redirect("/sites/account/subscription/restart/pay");
    next();
  })

  .get(function (req, res) {
    res.render("dashboard/account/restart", {
      title: "Restart your subscription",
      breadcrumb: "Restart",
    });
  })

  .post(restartStripeSubscription, function (req, res) {
    email.RESTART(req.user.uid);
    res.message(req.baseUrl, "Restarted your subscription");
  });

Subscription.route("/restart/pay")

  .all(requireCancelledSubscription)

  .get(function (req, res) {
    res.render("dashboard/account/restart-pay", {
      title: "Restart your subscription",
      stripe_key: config.stripe.key,
      breadcrumb: "Restart",
    });
  })

  .post(recreateStripeSubscription, function (req, res) {
    email.RESTART(req.user.uid);
    res.message(req.baseUrl, "Restarted your subscription");
  });

async function determineNewPlan(req, res, next) {
  // The same price on the other interval, in the same currency, from the
  // price list. A legacy plan switches to its legacy counterpart; a current
  // one to the Price with the other interval's lookup_key, which charges
  // the subscription's currency.
  const current = plans.fromSubscription(req.user.subscription);
  const counterpart = plans.counterpart(current);

  if (!counterpart) return next(new Error("You cannot switch your plan"));

  // A subscription on one of Stripe's legacy Plans (monthly_6) moves to the
  // Plan for the other interval (yearly_72), as before the Prices
  const item = stripe.item(req.user.subscription);
  const priceID =
    (item && item.price && item.price.id) ||
    (req.user.subscription.plan && req.user.subscription.plan.id);
  const onPlan = !!current.stripe.plan && current.stripe.plan === priceID;

  try {
    req.new_plan_id =
      counterpart.legacy || (onPlan && counterpart.stripe.plan)
        ? counterpart.stripe.plan
        : await stripe.priceFor(counterpart);
  } catch (err) {
    return next(err);
  }

  if (!req.new_plan_id) return next(new Error("You cannot switch your plan"));

  req.current_plan = current;
  req.new_plan = counterpart;

  return next();
}

async function requireCancelledSubscription(req, res, next) {
  // Only a cancelled Stripe subscription can be restarted: PayPal can't
  // reactivate a cancelled subscription. Historical PayPal data on a user
  // with a Stripe subscription doesn't matter.
  // A PayPal one restarts as a new PayPal subscription (./restart-paypal).
  if (restartPaypal.canRestart(req.user))
    return res.redirect("/sites/account/subscription/restart/paypal");

  if (!req.user.subscription || !req.user.subscription.customer) {
    if (req.user.isDisabled && !req.user.isSubscribed)
      return res.redirect("/sites/account/subscription/create");
    return res.redirect("/account/subscription");
  }

  if (!req.user.isSubscribed) return next();

  // Stored as active but gone from Stripe (its cancellation webhook was
  // missed): that can be restarted too
  try {
    const result = await checkStripeSubscription(req.user);
    if (result.state === "missing") return next();
  } catch (err) {
    return next(err);
  }

  res.redirect("/account/subscription");
}

function requireLackOfSubscription(req, res, next) {
  // Make sure the user does not have a subscription
  // otherwise they might create multiple
  if (!req.user.subscription || !req.user.subscription.customer) {
    next();
  } else {
    res.redirect("/account/subscription");
  }
}

function requireSubscription(req, res, next) {
  // Make sure the user has a subscription
  // otherwise they have nothing to cancel
  if (req.user.isSubscribed) {
    next();
  } else if (req.user.subscription && req.user.subscription.customer) {
    res.redirect("/account/restart");
  } else {
    res.redirect("/account/subscription");
  }
}

const paypal = require("../webhooks/paypal_webhook");

// Cancels at PayPal, then re-fetches the subscription so the CANCELLED status
// is saved and the cancellation email sent now rather than when PayPal's own
// webhook arrives. PayPal keeps the paid period running, as for Stripe's
// cancel_at_period_end, so access continues until it ends.
async function cancelPaypalSubscription(req, res, next) {
  const id = req.user.paypal && req.user.paypal.id;

  if (!id || req.user.paypal.status !== "ACTIVE") return next();

  try {
    const response = await fetch(
      `${config.paypal.api_base}/v1/billing/subscriptions/${id}/cancel`,
      {
        method: "POST",
        headers: {
          Authorization:
            "Basic " +
            Buffer.from(
              `${config.paypal.client_id}:${config.paypal.secret}`
            ).toString("base64"),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ reason: "Customer cancelled subscription" }),
      }
    );

    if (response.status !== 204) {
      const rejected = new Error(`PayPal cancel API error: ${response.status}`);
      // A 5xx is indeterminate: PayPal may have applied the cancel.
      rejected.rejected = response.status < 500;
      throw rejected;
    }
  } catch (err) {
    // A transport failure may come after PayPal applied the cancel, so ask
    // PayPal rather than report a failure for a subscription that is
    // cancelled. Otherwise the webhook repairs it when PayPal reports it.
    if (err.rejected) return next(err);

    try {
      const current = await paypal.updateSubscription(id);
      if (current && current.status === "CANCELLED") return next();
    } catch (fetchErr) {
      console.log("PayPal cancel: reconcile after failure failed:", fetchErr);
    }

    return next(err);
  }

  // PayPal has cancelled, so a failed re-fetch is not a failed cancellation.
  // Don't write CANCELLED locally: PayPal's BILLING.SUBSCRIPTION.CANCELLED
  // webhook will save the status and send the email, and it only does so if
  // it sees the transition.
  try {
    await paypal.updateSubscription(id);
  } catch (err) {
    console.log("PayPal cancel: re-fetch after cancelling failed:", err);
  }

  next();
}

// The cancel page's view of the open invoices, for a few minutes, so
// visiting it again doesn't wait on Stripe. Keyed on the stored subscription's
// status and period, which the webhook changes when Stripe issues, collects
// or voids a renewal. Cancelling reads them afresh.
const openInvoicesCache = new LRUCache({ max: 1000, ttl: 5 * 60 * 1000 });

async function cachedOpenInvoices(subscription) {
  const cacheKey = [
    subscription.id,
    subscription.status,
    subscriptionLifecycle.stripePeriodEndAtMs(subscription),
  ].join(":");

  let open = openInvoicesCache.get(cacheKey);

  if (!open) {
    open = await openInvoices(subscription);
    openInvoicesCache.set(cacheKey, open);
  }

  return open;
}

// The open invoices of a Stripe subscription that the customer owes, which
// are voided if it is cancelled at once. A renewal whose payment is under
// way (an Indian card's, which waits a day after the bank's notice) is left
// out: it is being paid, so the period is paid for, and voiding it would
// cancel the payment.
async function openInvoices(subscription) {
  if (!subscription || !subscription.id || !subscription.customer) return [];

  const list = await stripe.client().invoices.list({
    subscription: subscription.id,
    status: "open",
    limit: 100,
    expand: ["data.payments"],
  });

  return stripe.owedInvoices(list.data);
}

// Whether the subscription's renewal is unpaid, given its open invoices:
// Stripe has issued it and moved the period on, but the customer hasn't
// paid for that period. An emailed renewal is open from the day it is
// issued, before the subscription falls past due. Another open invoice
// (sites added mid-period) leaves a paid period paid.
function unpaidRenewal(subscription, open) {
  return Boolean(
    subscription &&
    subscription.id &&
    (subscription.status === "past_due" ||
      subscription.status === "unpaid" ||
      open.some((invoice) => invoice.billing_reason === "subscription_cycle"))
  );
}

// Cancelling with the renewal unpaid ends the subscription now: running it
// to the end of the period would give the customer a period they never paid
// for, a year on a yearly plan. Then its open invoices are voided, so
// they're no longer owed. The cancelled subscription is stored, and Stripe's
// deleted event closes the account and emails the customer, once
// (update_subscription); if that never comes, the scheduler closes it.
async function cancelUnpaidRenewal(req, open) {
  const client = stripe.client();

  const subscription = await client.subscriptions.cancel(
    req.user.subscription.id,
    {
      prorate: false,
      invoice_now: false,
      expand: stripe.STORED_EXPAND,
    }
  );

  if (!subscription) throw new Error("No subscription");

  for (const invoice of open) {
    try {
      await client.invoices.voidInvoice(invoice.id);
    } catch (err) {
      // The subscription has ended, so the account closes anyway
      console.log("Cancel: could not void invoice", invoice.id, err);
    }
  }

  await User.set(req.user.uid, { subscription: subscription });
}

async function cancelStripeSubscription(req, res, next) {
  if (!req.user.subscription.customer) return next();

  try {
    const open = await openInvoices(req.user.subscription);

    if (unpaidRenewal(req.user.subscription, open)) {
      await cancelUnpaidRenewal(req, open);
      req.endedStripe = true;
      return next();
    }
  } catch (err) {
    return next(err);
  }

  try {
    const subscription = await stripe
      .client()
      .subscriptions.update(req.user.subscription.id, {
        cancel_at_period_end: true,
        expand: stripe.STORED_EXPAND,
      });

    if (!subscription) return next(new Error("No subscription"));

    req.cancelledStripe = true;
    await User.set(req.user.uid, { subscription: subscription });
  } catch (err) {
    return next(err);
  }

  next();
}

// If the customer's subscription has expired it will
// not be possible for them to restart it. Instead
// we create a new one for them. When the bank wants
// 3D Secure for the first payment, confirm-payment.html
// posts the PaymentIntent back to this same URL.
async function recreateStripeSubscription(req, res, next) {
  const customer = req.user.subscription.customer;
  let subscription;

  try {
    const returned = cardPayment.returnedIntent(req.body, "pi_");

    if (returned) {
      subscription = await cardPayment.finishSubscription(
        req,
        "restart",
        returned
      );
    } else {
      const paymentMethod = cardPayment.paymentMethodFrom(req.body);

      await cardPayment.attachAsDefault(customer, paymentMethod);

      // The same price as before, in the same currency: a subscription
      // keeps the currency it started in (#3096)
      const item = stripe.item(req.user.subscription);
      const previousPrice =
        (item && item.price && item.price.id) || req.user.subscription.plan.id;

      subscription = await cardPayment.startSubscription(req, res, {
        flow: "restart",
        customer: customer,
        plan: previousPrice,
        currency: req.user.subscription.currency,
        quantity: req.user.subscription.quantity || 1,
        paymentMethod: paymentMethod,
      });

      // The bank wants 3D Secure: confirm-payment.html is rendered
      if (!subscription) return;
    }

    await saveStartedSubscription(req.user, subscription);
  } catch (err) {
    return next(err);
  }

  next();
}

// If I created a blog for the customer manually they will
// not have a stripe subscription. In order to create new
// blogs they will need one.
async function createStripeSubscription(req, res, next) {
  let subscription;

  try {
    const returned = cardPayment.returnedIntent(req.body, "pi_");

    if (returned) {
      subscription = await cardPayment.finishSubscription(
        req,
        "create",
        returned
      );
    } else {
      const paymentMethod = cardPayment.paymentMethodFrom(req.body);
      // Priced in USD, as the page shows: these accounts were set up by
      // hand, and the currency menu is only on the sign-up page
      const plan = plans.current("month");
      const price = await stripe.priceFor(plan);
      const customer = await cardPayment.createCustomer(
        req.user.email,
        paymentMethod
      );

      subscription = await cardPayment.startSubscription(req, res, {
        flow: "create",
        customer: customer.id,
        newCustomer: true,
        plan: price,
        currency: plan.currency,
        quantity: req.user.blogs.length,
        paymentMethod: paymentMethod,
      });

      // The bank wants 3D Secure: confirm-payment.html is rendered
      if (!subscription) return;
    }

    await saveStartedSubscription(req.user, subscription);
  } catch (err) {
    return next(err);
  }

  next();
}

// A closed account reopens once its new subscription is paid: the account
// and its sites come back, as the webhook does on a subscription update
async function saveStartedSubscription(user, subscription) {
  if (user.isDisabled && subscription.status === "active")
    return await User.enable(user, { subscription: subscription });

  await User.set(user.uid, { subscription: subscription });
}

async function retrieveSubscription(req, res, next) {
  if (!req.user.subscription.customer) return next();

  let subscription;

  try {
    subscription = await stripe.retrieveSubscription(
      req.user.subscription.customer,
      req.user.subscription.id
    );
  } catch (err) {
    if (err && err.code === "resource_missing") {
      return res.redirect("/account/subscription/restart/pay");
    }

    return next(err);
  }

  if (!subscription) return next(new Error("No subscription"));

  try {
    await User.set(req.user.uid, { subscription: subscription });
  } catch (err) {
    return next(err);
  }

  next();
}

async function restartStripeSubscription(req, res, next) {
  if (!req.user.subscription.customer) return next();

  try {
    const subscription = await stripe
      .client()
      .subscriptions.update(req.user.subscription.id, {
        cancel_at_period_end: false,
        expand: stripe.STORED_EXPAND,
      });

    if (!subscription) return next(new Error("No subscription"));

    await User.set(req.user.uid, { subscription: subscription });
  } catch (err) {
    return next(err);
  }

  next();
}

module.exports = Subscription;
