const prettyPrice = require("../../../helper/prettyPrice");

// What a customer's credit leaves of a Stripe bill, in their currency's
// smallest unit: Stripe takes it off the invoice, and keeps what is left for
// later ones. Undefined when there is no credit in the bill's currency.
module.exports = function applyCredit(customer, bill, currency) {
  if (!customer || !(customer.balance < 0) || customer.currency !== currency)
    return;

  const credit = -customer.balance;
  const left = credit - bill;

  return {
    amount: prettyPrice(credit, currency),
    covers: left >= 0,
    toPay: prettyPrice(Math.max(-left, 0), currency),
    left: left > 0 && prettyPrice(left, currency),
  };
};
