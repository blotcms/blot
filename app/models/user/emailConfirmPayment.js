const client = require("../client");
const email = require("../../helper/email");
const prettyPrice = require("../../helper/prettyPrice");
const key = require("./key");

// Longer than an invoice stays open: Stripe marks the subscription unpaid
// after 15 days, and Blot removes the account well before this expires
const CLAIM_SECONDS = 60 * 60 * 24 * 60;

// The last 4 digits of the card Stripe charges, from the copy of the
// customer's cards stored on the user (see syncPaymentMethods)
function defaultCardLast4(user) {
  const cards = (user && user.paymentMethods) || [];
  const card = cards.find(function (paymentMethod) {
    return paymentMethod.isDefault;
  });
  return (card && card.last4) || "";
}

// Emails a customer whose renewal invoice is waiting for their bank's
// confirmation (3D Secure) a link to the overdue payment page, where one
// click pays it with the card on file. Both the invoice webhook and the
// subscription webhook can see the same invoice, and Stripe retries each,
// so whichever claims the invoice first sends the email. Resolves to
// whether this call sent it. If the send fails the claim is released, so a
// retry can send it, and the error is thrown.
module.exports = async function emailConfirmPayment(user, invoice) {
  const claim = key.confirmPaymentEmail(user.uid, invoice.id);

  const claimed = await client.set(claim, "1", { NX: true, EX: CLAIM_SECONDS });

  if (!claimed) return false;

  try {
    await email.CONFIRM_PAYMENT(user.uid, {
      amountDue: prettyPrice(invoice.amount_due || 0, invoice.currency),
      last4: defaultCardLast4(user),
    });
  } catch (err) {
    try {
      await client.del(claim);
    } catch (delErr) {
      console.error("Failed to release the confirm payment claim", delErr);
    }
    throw err;
  }

  return true;
};
