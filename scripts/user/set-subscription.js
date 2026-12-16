const from = process.argv[2];
const newSubscriptionID = process.argv[4];
const newCustomerID = process.argv[3];
const stripe = require("../../app/helper/stripe");

const User = require("../../app/models/user");

async function main() {
  let user;

  try {
    user = await User.getByEmail(from);
  } catch {
    // Ignored before: a failed lookup ends as "No user" below
  }

  if (!user) throw "No user";
  if (!newSubscriptionID) throw "No Subscription id";
  if (!newCustomerID) throw "No Customer id";

  console.log("Previous subscription is ", user.subscription);

  const subscription = await stripe.retrieveSubscription(
    newCustomerID,
    newSubscriptionID
  );

  if (!subscription) throw "No subscription found from Stripe";

  console.log("------------------");
  console.log("new subscription is:");

  console.log(subscription);

  await User.set(user.uid, { subscription: subscription });
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
