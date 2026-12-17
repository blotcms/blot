// Lists a PayPal subscription a customer's current one replaced, so its
// payments show on their Payments page again. A restart records the old
// subscription itself (dashboard/account/restart-paypal.js); restarts made
// before it did (15-16 Dec 2026) lost it.
//
//   node scripts/user/add-previous-paypal-subscription.js <uid> <subscription id> [--apply]
//
// Checks that PayPal knows the subscription and that it isn't the current
// one. Without --apply it only prints what it would do. Rerunning is safe:
// an id already listed is left as it is.

const User = require("../../app/models/user");
const { request, subscriptionPath } = require("../../app/helper/paypal");

const SUBSCRIPTION_ID = /^I-[A-Z0-9]+$/;

async function main(argv) {
  const apply = argv.includes("--apply");
  const [uid, id] = argv.filter((arg) => arg !== "--apply");

  if (!uid || !id || !SUBSCRIPTION_ID.test(id))
    throw new Error(
      "Usage: node scripts/user/add-previous-paypal-subscription.js <uid> <subscription id> [--apply]"
    );

  const user = await User.getById(uid);

  if (!user) throw new Error("No user " + uid);
  if (user.paypal && user.paypal.id === id)
    throw new Error(id + " is the current subscription");

  const previous = user.paypalPrevious || [];

  if (previous.includes(id)) {
    console.log(id, "is already listed");
    return;
  }

  const found = await request("GET", subscriptionPath(id));

  if (found.status !== 200 || !found.body || found.body.id !== id)
    throw new Error(
      "PayPal has no subscription " + id + " (" + found.status + ")"
    );

  console.log(
    "Subscription",
    id,
    "status",
    found.body.status,
    "created",
    found.body.create_time
  );

  // Oldest first, as the restart lists them; this one predates any listed
  const paypalPrevious = [id].concat(previous);

  if (!apply) {
    console.log("Would set paypalPrevious to", paypalPrevious);
    return;
  }

  await User.set(uid, { paypalPrevious });
  console.log("Set paypalPrevious to", paypalPrevious);
}

main(process.argv.slice(2)).then(
  () => process.exit(0),
  (err) => {
    console.error(err.message || err);
    process.exit(1);
  }
);
