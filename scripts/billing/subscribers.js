// Counts Blot's subscribers per price, from the subscriptions stored on each
// account: Stripe's and PayPal's (PayPal has no API to list a plan's
// subscribers). Read-only. Run it where Redis is, e.g. inside a unit:
//
//   NODE_PATH=app node scripts/billing/subscribers.js
//
// An account counts when its subscription is current: Stripe active,
// trialing or past due, or PayPal ACTIVE. Plans that aren't in the price
// list (config/billing/prices.js) are listed by id.
const each = require("../each/user");
const plans = require("../../app/models/plans");

const STRIPE_CURRENT = ["active", "trialing", "past_due", "unpaid"];

// The row an account's subscription belongs to, or null
function rowFor(user) {
  const paypal = user.paypal || {};
  const subscription = user.subscription || {};

  if (paypal.status === "ACTIVE") {
    const plan = plans.fromPaypal(paypal.plan_id);
    return {
      key: "paypal " + paypal.plan_id,
      provider: "paypal",
      id: paypal.plan_id,
      plan,
      sites: parseInt(paypal.quantity) || 0,
    };
  }

  if (subscription.customer && STRIPE_CURRENT.includes(subscription.status)) {
    // The item's Price when there is one (a multi-currency Price's plan
    // carries only its USD amount), else the stored plan
    const item =
      subscription.items &&
      Array.isArray(subscription.items.data) &&
      subscription.items.data[0];
    const object = (item && item.price) || subscription.plan || {};
    const plan = plans.fromSubscription(subscription);
    return {
      key: "stripe " + object.id + " " + (subscription.currency || ""),
      provider: "stripe",
      id: object.id,
      plan,
      sites: subscription.quantity || 0,
    };
  }

  return null;
}

function tally(users) {
  const rows = new Map();

  for (const user of users) {
    const row = rowFor(user);
    if (!row) continue;
    if (!rows.has(row.key))
      rows.set(row.key, Object.assign(row, { count: 0, total: 0 }));
    const existing = rows.get(row.key);
    existing.count++;
    existing.total += row.sites;
  }

  return Array.from(rows.values()).sort((a, b) => b.count - a.count);
}

function describeRow(row) {
  const price = row.plan
    ? plans.format(row.plan.amount, row.plan.currency) +
      " a " +
      row.plan.interval
    : "not in the price list";
  return (
    row.provider +
    " " +
    row.id +
    " (" +
    price +
    "): " +
    row.count +
    " subscribers, " +
    row.total +
    " sites"
  );
}

async function main() {
  const users = [];
  await each(async (user) => {
    users.push({
      paypal: user.paypal,
      subscription: user.subscription,
    });
  });

  for (const row of tally(users)) console.log(describeRow(row));
}

module.exports = { tally, rowFor };

if (require.main === module)
  main().then(
    () => process.exit(0),
    (err) => {
      console.error(err);
      process.exit(1);
    }
  );
