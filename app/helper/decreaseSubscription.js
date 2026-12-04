const stripe = require("helper/stripe");
const User = require("models/user");
const Email = require("helper/email");

// Reduces a customer's Stripe subscription to the number of sites they have
// left, after a site was deleted. The quantity comes from the owner's current
// blogs, not from taking one off the stored quantity, so running it again
// changes nothing. Used by the delete route and by the scheduler, which
// finishes it when a deploy interrupted the route.
//
// Resolves to { changed, quantity } or { skipped: reason } when the account is
// deleted, has no active Stripe subscription (cancelled, PayPal, free) or is
// not paying for more sites than it has. Rejects if Stripe fails.
//
// A subscription is never for fewer than one site, and a customer with free
// sites has more sites than quantity, which is left alone.
//
// The unused part of the period is credited (proration_behavior
// "create_prorations"): Stripe keeps the credit on the customer's balance and
// takes it off their next bill. Adding a site charges its share of the
// period at once (dashboard/account/create-site.js), so deleting one and
// adding another in the same period costs nothing extra.
//
// Only for a period that began once added sites were charged straight
// away (CHARGED_FROM, the deploy of step 7 of #3096). Before then a site
// added mid-period was free until renewal, so crediting it would pay back
// time never charged for. A period that began earlier gets no credit, as
// before; every subscription has renewed past it within a year.
const CHARGED_FROM = Date.UTC(2026, 11, 5) / 1000;
async function decreaseSubscription(uid) {
  const user = await User.getById(uid);

  if (!user) return { skipped: "no user" };

  const subscription = user.subscription;

  if (
    !subscription ||
    !subscription.customer ||
    !subscription.id ||
    subscription.status !== "active"
  )
    return { skipped: "no active subscription" };

  const quantity = Math.max(1, (user.blogs || []).length);

  if (quantity >= subscription.quantity) return { skipped: "already reduced" };

  const updated = await stripe.client().subscriptions.update(subscription.id, {
    ...stripe.itemChange(subscription, { quantity: quantity }),
    proration_behavior:
      subscription.current_period_start >= CHARGED_FROM
        ? "create_prorations"
        : "none",
    expand: stripe.STORED_EXPAND,
  });

  if (!updated) throw new Error("No subscription");

  await User.set(uid, { subscription: updated });
  Email.SUBSCRIPTION_DECREASE(uid);

  return { changed: true, quantity: quantity };
}

module.exports = decreaseSubscription;
module.exports.CHARGED_FROM = CHARGED_FROM;
