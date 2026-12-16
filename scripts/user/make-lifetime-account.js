const from = process.argv[2];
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

  console.log("Removing:", user.subscription);

  const subscriptionID = user.subscription.id;

  try {
    await stripe.client().subscriptions.cancel(subscriptionID);
  } catch (err) {
    console.error(err);
  }

  await User.set(user.uid, { subscription: {} });
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
