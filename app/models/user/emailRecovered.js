const client = require("../client");
const email = require("../../helper/email");
const key = require("./key");

// Long enough to cover the Stripe webhook arriving after the overdue
// payment page, or the other way round
const CLAIM_SECONDS = 60 * 60;

// Sends the RECOVERED email for a subscription that was overdue and is now
// active. When an overdue customer pays, the overdue payment page and the
// Stripe webhook both see the change, often before either has saved it, so
// whichever claims the key first sends the email and the other skips it.
// Resolves to whether this call sent it. It never rejects: a missed admin
// email must not fail the payment page or the webhook.
module.exports = async function emailRecovered(uid, subscriptionId) {
  let claimed;

  try {
    claimed = await client.set(key.recoveredEmail(uid, subscriptionId), "1", {
      NX: true,
      EX: CLAIM_SECONDS,
    });
  } catch (err) {
    console.error("Failed to claim the recovery email", uid, err);
    return false;
  }

  if (!claimed) return false;

  email.RECOVERED(uid);
  return true;
};
