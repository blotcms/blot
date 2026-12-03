const stripe = require("helper/stripe");

module.exports = async (customerID) => {
  // refund all of the customer's charges
  const invoices = await stripe
    .legacy()
    .invoices.list({ customer: customerID });
  for (const invoice of invoices.data) {
    if (invoice.status !== "paid") {
      console.log(`Skipping invoice ${invoice.id} because it is not paid`);
      continue;
    }

    try {
      console.log(
        `Refunding invoice ${invoice.id} for reasons of suspected fraud`
      );
      await stripe.legacy().refunds.create({
        ...stripe.invoiceRefundTarget(invoice),
        reason: "fraudulent",
      });
    } catch (err) {
      if (err.code === "charge_already_refunded") {
        console.log(`Charge ${invoice.charge} already refunded`);
      } else if (err.code === "charge_disputed") {
        console.log(`Charge ${invoice.charge} is disputed`);
      } else {
        throw err;
      }
    }
  }

  // delete the customer
  console.log(`Deleting customer ${customerID}`);
  await stripe.legacy().customers.del(customerID);

  console.log(`Deleted customer ${customerID}`);
  return true;
};

if (require.main === module) {
  module.exports(process.argv[2]);
}
