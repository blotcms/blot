// Iterate over Stripe customers and check if they have created a blog or nor
// If there are users without a blog, log their information to the console
// so we can investigate further as to why they haven't created a blog yet
const User = require("../models/user");
const stripe = require("../helper/stripe");

// A lookup that fails counts as no user found, as it always has
const getByCustomerId = async (customerId) => {
  try {
    return await User.getByCustomerId(customerId);
  } catch (err) {
    return undefined;
  }
};

module.exports = async function (startingAfter = null) {
  const stripeClient = stripe.client();

  if (!stripeClient) {
    throw new Error("BLOT_STRIPE_SECRET is not set");
  }

  const suspectedUsers = [];

  console.log(
    "listing 100 customers starting after",
    startingAfter || "beginning"
  );

  const parameters = startingAfter
    ? { limit: 100, starting_after: startingAfter }
    : { limit: 100 };
  const response = await stripeClient.customers.list(parameters);

  for (const customer of response.data) {
    // if the customer was created more than 7 days ago, finish the script
    const created = new Date(customer.created * 1000);
    const now = new Date();
    const diff = now - created;
    const days = diff / (1000 * 60 * 60 * 24);

    if (days > 7) {
      console.log("Checked the last 7 days of customers, finishing script");
      return suspectedUsers;
    }

    const user = await getByCustomerId(customer.id);

    if (!user) {
      suspectedUsers.push(customer);
    }
  }

  if (!response.has_more) {
    console.log("No more customers to fetch");
    return suspectedUsers;
  }

  return module.exports(response.data[response.data.length - 1].id);
};

if (require.main === module) {
  module.exports().then((suspectedUsers) => {
    suspectedUsers.forEach((customer) => {
      console.log(
        `No user found for customer ${customer.id} with email ${customer.email}`
      );
      console.log(`https://dashboard.stripe.com/customers/${customer.id}`);
      console.log("node scripts/user/refund-and-delete.js", customer.id);
    });
  });
}
