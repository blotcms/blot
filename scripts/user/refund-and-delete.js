const stripe = require("../../app/helper/stripe");

module.exports = async (customerID) => {
  // refund all of the customer's charges
  const invoices = await stripe
    .client()
    .invoices.list({ customer: customerID, expand: ["data.payments"] });
  for (const invoice of invoices.data) {
    if (invoice.status !== "paid") {
      console.log(`Skipping invoice ${invoice.id} because it is not paid`);
      continue;
    }

    const target = stripe.invoiceRefundTarget(invoice);

    if (!target) {
      console.log(`Skipping invoice ${invoice.id} because nothing was paid`);
      continue;
    }

    try {
      console.log(
        `Refunding invoice ${invoice.id} for reasons of suspected fraud`
      );
      await stripe.client().refunds.create({
        ...target,
        reason: "fraudulent",
      });
    } catch (err) {
      if (err.code === "charge_already_refunded") {
        console.log(`Invoice ${invoice.id} already refunded`);
      } else if (err.code === "charge_disputed") {
        console.log(`Invoice ${invoice.id} is disputed`);
      } else {
        throw err;
      }
    }
  }

  // delete the customer
  console.log(`Deleting customer ${customerID}`);
  await stripe.client().customers.del(customerID);

  console.log(`Deleted customer ${customerID}`);
  return true;
};

if (require.main === module) {
  module.exports(process.argv[2]);
}
