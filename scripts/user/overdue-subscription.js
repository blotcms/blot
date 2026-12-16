// Makes a Blot account whose Stripe renewal has failed, to try the overdue
// payment page with. Test mode and sandboxes only: it refuses a live key.
//
// The Stripe customer lives on a test clock. The script subscribes it with
// a card that works, swaps in one that declines, then moves the clock past
// the end of the first period so the renewal fails. Run `stripe listen` to
// see the webhooks the failure sends to the local server.
//
// Usage: node scripts/user/overdue-subscription.js [card]
// where card is a test PaymentMethod for the renewal, by default
// pm_card_chargeCustomerFail (declined). Use pm_card_authenticationRequired
// for a renewal that waits for 3D Secure.

const Blog = require("../../app/models/blog");
const User = require("../../app/models/user");
const stripe = require("../../app/helper/stripe");
const plans = require("../../app/models/plans");
const { randomUUID: uuid } = require("crypto");
const access = require("../blog/access");
const fetchSubscription = require("./fetch-subscription-from-stripe");

const email = "overdue" + Date.now() + "@example.com";
const password = "x";
const DAY = 24 * 60 * 60;

if (require.main === module)
  main(process.argv[2]).then(
    async function (result) {
      const url = await access(result.email);
      console.log("Unpaid invoice found for " + result.email + ":");
      console.log(url);
      console.log("Use password:", password);
      process.exit();
    },
    function (err) {
      console.error(err);
      process.exit(1);
    }
  );

function wait(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

// Moves the test clock and waits for Stripe to catch up with it
async function advance(client, clock, to) {
  await client.testHelpers.testClocks.advance(clock.id, { frozen_time: to });

  for (;;) {
    const current = await client.testHelpers.testClocks.retrieve(clock.id);
    if (current.status === "ready") return;
    if (current.status === "internal_failure")
      throw new Error("The test clock failed to advance");
    await wait(2000);
  }
}

// Polls Stripe until the customer has an unpaid invoice, 5s apart
async function waitForUnpaidInvoices(client, customerID) {
  for (;;) {
    const res = await client.invoices.list({ customer: customerID });
    const invoices = res.data.filter(function (invoice) {
      return stripe.invoiceOwed(invoice);
    });

    if (invoices.length) return invoices;

    console.log("No unpaid invoices yet, waiting 5s and trying again...");
    await wait(5000);
  }
}

async function main(renewalCard) {
  const client = stripe.client();

  if (!client) throw new Error("Stripe is not configured");

  const balance = await client.balance.retrieve();
  if (balance.livemode) throw new Error("Refusing to run with a live key");

  const now = Math.floor(Date.now() / 1000);
  const clock = await client.testHelpers.testClocks.create({
    frozen_time: now,
    name: "Overdue " + email,
  });

  const customer = await client.customers.create({
    email: email,
    description: "Blot subscription",
    test_clock: clock.id,
    payment_method: "pm_card_visa",
    invoice_settings: { default_payment_method: "pm_card_visa" },
  });

  const subscription = await client.subscriptions.create({
    customer: customer.id,
    items: [{ price: plans.current("month").stripe.plan, quantity: 1 }],
    billing_mode: { type: "classic" },
  });

  const passwordHash = await User.hashPassword(password);
  const user = await User.create(email, passwordHash, subscription, {});

  await Blog.create(user.uid, {
    handle: "overdue" + uuid().split("-").join(""),
  });

  // The card the renewal is charged to
  const card = await client.paymentMethods.attach(
    renewalCard || "pm_card_chargeCustomerFail",
    { customer: customer.id }
  );

  await client.customers.update(customer.id, {
    invoice_settings: { default_payment_method: card.id },
  });

  await client.subscriptions.update(subscription.id, {
    default_payment_method: card.id,
  });

  // Past the end of the first period, and the hour Stripe waits before
  // charging a renewal
  const periodEnd = stripe.toStored(subscription).current_period_end;
  await advance(client, clock, periodEnd + DAY / 12);

  const invoices = await waitForUnpaidInvoices(client, customer.id);

  await fetchSubscription(await User.getById(user.uid));

  return { email: email, invoices: invoices, clock: clock.id };
}
