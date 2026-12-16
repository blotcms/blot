const from = process.argv[2];
const to = process.argv[3];

const get = require("../get/user");

const User = require("../../app/models/user");

console.log(from);
console.log(to);

async function main() {
  const { user: oldUser } = await get(from);
  const { user: newUser } = await get(to);

  const customerID = oldUser.subscription.customer;

  const newSubscription = { subscription: oldUser.subscription };
  const oldSubscription = {
    subscription: newUser.subscription,
  };

  console.log("Customer ID", customerID);

  console.log("Subscription for ", to);
  console.log(newSubscription);

  console.log("Subscription for ", from);
  console.log(oldSubscription);

  await User.set(newUser.uid, newSubscription);
  await User.disable(oldUser, oldSubscription);
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
