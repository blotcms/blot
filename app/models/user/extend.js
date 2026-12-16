const amountInWords = require("../../helper/amountInWords");
const prettyDate = require("../../helper/prettyDate");
const plans = require("../plans");
const subscriptionLifecycle = require("./subscriptionLifecycle");
const markPaymentMethodExpiry = require("./paymentMethodExpiry");
const deletionDates = require("./deletionDates");

module.exports = function extend(user) {
  // True if the user has set a password, false otherwise
  user.hasPassword = !!user.passwordHash;

  // Don't expose these to the
  // view renderer
  delete user.credentials;
  delete user.passwordHash;
  delete user.created;
  delete user.welcomeEmailSent;

  user.pretty = {};

  const subscription = user.subscription;

  if (subscription) {
    if (subscription.plan) {
      // Priced in the subscription's own currency, from the price list or
      // the Price: on a multi-currency Price the plan's amount is in USD.
      // Null for a price that can't be told, which shows no price.
      const stripePlan = plans.fromSubscription(subscription);
      const interval = stripePlan
        ? stripePlan.interval
        : subscription.plan.interval;

      user.totalFee = stripePlan
        ? stripePlan.amount * subscription.quantity
        : 0;
      user.currency = stripePlan ? stripePlan.currency : undefined;
      user.pretty.amount = subscription.quantity;
      user.pretty.s = subscription.quantity === 1 ? "" : "s";
      user.pretty.amount_in_words = amountInWords(subscription.quantity);
      user.pretty.interval = interval;
      user.pretty.expiry = prettyDate(subscription.current_period_end * 1000);
      if (stripePlan) {
        user.pretty.price = plans.format(
          stripePlan.amount * subscription.quantity,
          stripePlan.currency
        );
        // The price of one site, for "2 sites × $6"
        user.pretty.unit_price = plans.format(
          stripePlan.amount,
          stripePlan.currency
        );
      }
      user.pretty.several = subscription.quantity > 1;
      user.isMonthly = interval === "month";
    }

    if (subscription.cancel_at_period_end) user.cancel_at_period_end = true;

    if (
      (!subscription.cancel_at_period_end &&
        subscription.status === "active") ||
      subscription.status === "trialing"
    )
      user.isSubscribed = true;

    if (subscription.cancel_at_period_end) user.willCancel = true;

    if (!subscription.customer && !user.paypal.status)
      user.isFreeForLife = true;

    if (subscription.status === "unpaid") user.isUnpaid = true;

    if (subscription.status === "past_due") user.isPastDue = true;

    // Not an old, cancelled Stripe subscription once a PayPal one has taken
    // over: PayPal's rules below decide
    if (
      subscriptionLifecycle.shouldDisableFromStripeSubscription(subscription) &&
      !subscriptionLifecycle.paypalTakesOver(user)
    )
      user.isDisabled = true;

    if (user.isUnpaid || user.isPastDue) user.needsToPay = true;
  }

  // A Stripe customer's leftover PayPal record is history, not their plan:
  // PayPal only takes over from Stripe once it is ACTIVE, or suspended for
  // missed payments with the Stripe subscription over
  // (subscriptionLifecycle.paypalTakesOver).
  const paypalIsCurrent = subscriptionLifecycle.paypalIsCurrent(user);

  user.usesPaypal = paypalIsCurrent;

  if (paypalIsCurrent) {
    if (user.paypal.status === "ACTIVE") user.isSubscribed = true;

    // PayPal keeps a cancelled subscription running to the end of the paid
    // period, like Stripe's cancel_at_period_end, so show the same notice.
    if (user.paypal.status === "CANCELLED") {
      user.willCancel = true;
      user.cancel_at_period_end = true;
    }

    // PayPal can't reactivate a stopped subscription, so it restarts as a
    // new one (dashboard/account/restart-paypal)
    if (user.paypal.id && ["CANCELLED", "EXPIRED"].includes(user.paypal.status))
      user.paypalCanRestart = true;

    if (subscriptionLifecycle.shouldDisableFromPaypalSubscription(user.paypal))
      user.isDisabled = true;

    // Behind on payments, whether PayPal is still retrying or has suspended
    // the subscription: like a Stripe past_due one, the customer is sent to
    // the overdue payment page (dashboard/account/pay-subscription)
    if (subscriptionLifecycle.paypalOverdueStartedAtMs(user.paypal)) {
      user.isPastDue = true;
      user.needsToPay = true;
      user.paypalOverdue = true;
    }

    // Null for a plan that isn't in the price list (config/billing/prices.js):
    // the account still works, without a price to show
    const plan = plans.fromPaypal(user.paypal.plan_id);

    const quantity = parseInt(user.paypal.quantity);

    user.isMonthly = plan ? plan.interval === "month" : undefined;
    user.totalFee = plan ? plan.amount * quantity : 0;
    user.currency = plan ? plan.currency : undefined;
    if (plan) user.pretty.interval = plan.interval;
    user.pretty.amount = quantity;
    user.pretty.s = quantity === 1 ? "" : "s";
    user.pretty.amount_in_words = amountInWords(quantity);

    // if the user has cancelled their subscription, next_billing_time will be null
    const billing = user.paypal.billing_info || {};
    const lastPayment = billing.last_payment && billing.last_payment.time;

    if (billing.next_billing_time) {
      user.pretty.expiry = prettyDate(
        new Date(billing.next_billing_time).getTime()
      );
    } else if (lastPayment && plan) {
      user.pretty.expiry = prettyDate(
        new Date(lastPayment).getTime() + plan.intervalMs
      );
    }

    if (plan) {
      user.pretty.price = plans.format(plan.amount * quantity, plan.currency);
      user.pretty.unit_price = plans.format(plan.amount, plan.currency);
    }
    user.pretty.several = quantity > 1;
  }

  // A cancelled account closes when its paid period ends and Blot deletes
  // it a month later: the dates the cancel page, the closed account page
  // and the cancellation emails give
  const cancelled = deletionDates.cancelled(user);

  if (cancelled) {
    user.pretty.closes = cancelled.closes;
    user.pretty.deletion = cancelled.deletion;
  }

  // Whether to show a "manage payment methods" link at all: true for any
  // Stripe subscriber (the page manages their cards) and any PayPal
  // subscriber (the page instead points them at PayPal), since
  // subscription.status is only ever set for Stripe.
  user.showPaymentMethodsLink = Boolean(
    (subscription && subscription.status) || (user.paypal && user.paypal.status)
  );

  if (user.paymentMethods && user.paymentMethods.length) {
    markPaymentMethodExpiry(user.paymentMethods);

    user.paymentMethods.forEach(function (paymentMethod) {
      if (paymentMethod.isExpired) user.hasExpiredPaymentMethod = true;
      if (paymentMethod.isExpiringSoon)
        user.hasExpiringSoonPaymentMethod = true;
    });
  }

  if (user.blogs.length !== 1) {
    user.multipleBlogs = true;
    user.s = "s"; // used like this: you run blog{{s}} on blot...
    user.are = "are";
  } else {
    user.multipleBlogs = false;
    user.s = "";
    user.are = "is";
  }

  return user;
};
