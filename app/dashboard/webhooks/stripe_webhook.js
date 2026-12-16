/*

SIGNUP SUCCESS
customer.created
invoice.created
invoice.payment_succeeded
customer.card.created
charge.succeeded
customer.subscription.created

SIGNUP FAILED
charge.failed

UPDATE PAYMENT METHOD
customer.card.deleted
customer.card.created
customer.updated
customer.subscription.updated

CANCEL SUBSCRIPTION
customer.subscription.updated

RENEW SUCCESS
invoice.created
customer.subscription.updated
invoice.payment_succeeded
charge.succeeded
customer.updated IF prev failed renew attempt then

RENEW FAIL
invoice.created
customer.subscription.updated
invoice.payment_failed
charge.failed
customer.updated to set delinquent flag
invoice.updated to track attempted charges
customer.subscription.updated IF NOT FINAL CHARGE ATTEMPT
customer.subscription.deleted IF IS FINAL CHARGE ATTEMPT

RENEW NEEDS 3D SECURE
invoice.created
invoice.payment_action_required
customer.subscription.updated to past_due


*/

const parser = require("../../helper/bodyParser");
const Express = require("express");
const config = require("../../config");
const email = require("../../helper/email");
const User = require("../../models/user");
const emailRecovered = require("../../models/user/emailRecovered");
const emailConfirmPayment = require("../../models/user/emailConfirmPayment");
const subscriptionLifecycle = require("../../models/user/subscriptionLifecycle");
const deletionDates = require("../../models/user/deletionDates");
const syncPaymentMethods = require("../../models/user/syncPaymentMethods");
const stripeClients = require("../../helper/stripe");
const stripeEvents = require("./stripeEvents");

const webhooks = Express.Router();

// Stripe event codes
const UPDATED_SUBSCRIPTION = "customer.subscription.updated";
const DELETED_SUBSCRIPTION = "customer.subscription.deleted";
const PAYMENT_ACTION_REQUIRED = "invoice.payment_action_required";
const PAYMENT_METHOD_EVENTS = [
  "payment_method.attached",
  "payment_method.detached",
  "payment_method.updated",
  "payment_method.automatically_updated",
  "customer.updated",
];

// Error messages
const NO_SUBSCRIPTION = "No subscription retrieved from Stripe";
const NO_USER = "No user retrieved from the database";
const NO_STRIPE_CLIENT = "Stripe secret is not configured";

// The Stripe client (see helper/stripe), pinned to the same API version as
// the webhook endpoint
function getStripeClient() {
  return stripeClients.client();
}

function getPinnedClient() {
  const stripe = stripeClients.client();
  if (!stripe) throw new Error(NO_STRIPE_CLIENT);
  return stripe;
}

// Stripe retries any answer but a 2xx for days. An error that will happen
// again on every retry, such as a customer or subscription Stripe no longer
// has, or a customer who isn't on Blot, is acknowledged rather than retried.
// Network, rate limit, Stripe and Redis errors are worth retrying.
function isPermanent(err) {
  return (
    !!err &&
    (err.type === "StripeInvalidRequestError" || err.message === NO_USER)
  );
}

function failureStatus(err) {
  return isPermanent(err) ? 200 : 503;
}

// The PaymentIntent of an invoice's payment, read from Stripe when the
// invoice only names it
async function invoicePaymentIntent(invoice) {
  const intent = stripeClients.invoicePaymentIntent(invoice);
  if (!intent || typeof intent === "object") return intent;
  return getPinnedClient().paymentIntents.retrieve(intent);
}

// An open invoice whose payment is only waiting for the customer to
// confirm it with their bank (3D Secure)
async function awaitingAuthentication(invoice) {
  if (!invoice || invoice.status !== "open") return false;

  const intent = await invoicePaymentIntent(invoice);

  return (
    !!intent &&
    (intent.status === "requires_action" ||
      intent.status === "requires_source_action")
  );
}

// The invoice a past_due subscription is waiting on, when every invoice it
// still owes is only waiting for 3D Secure. Null when any of them failed
// for another reason, such as a declined card, which is what OVERDUE is
// for.
async function invoiceAwaitingAuthentication(subscriptionId) {
  const invoices = await getPinnedClient().invoices.list({
    subscription: subscriptionId,
    status: "open",
    limit: 10,
    expand: ["data.payments"],
  });

  const open = (invoices && invoices.data) || [];

  if (!open.length) return null;

  for (const invoice of open) {
    if (!(await awaitingAuthentication(invoice))) return null;
  }

  return open[0];
}

// Whether Stripe sent the event because of an API request, such as a
// payment the customer is making on a Blot page right now, rather than on
// its own, such as a renewal. Older API versions give the request's id,
// newer ones an object whose id is null for automatic events.
function causedByRequest(event) {
  const request = event.request;
  if (!request) return false;
  if (typeof request === "string") return true;
  return !!request.id;
}

// Emails the customer about an invoice waiting for 3D Secure, after the
// subscription is saved. A failed send is logged: the subscription is
// already saved, and the invoice webhook can still send it.
async function sendConfirmPayment(user, invoice) {
  try {
    await emailConfirmPayment(user, invoice);
  } catch (err) {
    console.error("Failed to email", user.uid, "to confirm a payment", err);
  }
}

// A renewal needs the customer to confirm the payment with their bank.
// Smart Retries won't retry it, so unless the customer acts the account
// falls overdue: email them a link to the overdue payment page. Stripe
// also sends this event while someone pays on a Blot page (sign-up, the
// overdue payment page), where 3D Secure runs on the page itself, so only
// renewals Stripe charged on its own count.
async function paymentActionRequired(event) {
  if (causedByRequest(event)) return;

  // Read the invoice and its PaymentIntent afresh
  const invoice = await getPinnedClient().invoices.retrieve(
    event.data.object.id,
    { expand: ["payments.data.payment.payment_intent"] }
  );

  if (invoice.billing_reason !== "subscription_cycle") return;
  if (!(await awaitingAuthentication(invoice))) return;

  const user = await User.getByCustomerId(invoice.customer);

  // Not a Blot customer
  if (!user) return;

  const subscription = user.subscription || {};

  // An invoice of a subscription the customer has since replaced, or of
  // one they've cancelled or an admin has paused: not worth chasing
  if (
    subscription.id &&
    subscription.id !== stripeClients.invoiceSubscription(invoice)
  )
    return;
  if (subscription.pause_collection || subscription.cancel_at_period_end)
    return;

  await emailConfirmPayment(user, invoice);
}

// Stripe sends us a webhook when user subscriptions change
// Some reasons they might change:
// - Renewal payment fails
// - I make some change to a user subscription directly on the
//   Stripe dashboard, this webhook tells Blot to pull the latest
//   state from Stripe.
// - There are probably other things I'm missing....

// If a signing secret is configured we verify Stripe's signature over the raw
// request body and construct the event via the Stripe SDK. If it is not
// configured, as in development, we fall back to parsing the (unverified)
// body; production refuses to start without it (scripts/deploy/verify-container).
// Returns the event, or null after already sending an error response.
//
// The endpoint is pinned to an API version in Stripe and posts to
// /stripe-webhook?version=<that version>. The query names the version for
// whoever reads the access log; the handler ignores it.
function verifyStripeEvent(req, res) {
  const rawBody = req.body;
  const signingSecret = config.stripe && config.stripe.webhook_secret;

  if (signingSecret) {
    const stripe = getStripeClient();

    if (!stripe || !stripe.webhooks || !stripe.webhooks.constructEvent) {
      console.error(NO_STRIPE_CLIENT);
      res.sendStatus(500);
      return null;
    }

    try {
      return stripe.webhooks.constructEvent(
        rawBody,
        req.headers["stripe-signature"],
        signingSecret
      );
    } catch (err) {
      console.error(
        "Stripe webhook signature verification failed:",
        err.message
      );
      res.sendStatus(400);
      return null;
    }
  }

  // No signing secret configured: preserve the previous, unverified behaviour.
  console.warn(
    "Stripe webhook signature NOT verified - set BLOT_STRIPE_WEBHOOK_SECRET to enable"
  );

  try {
    return Buffer.isBuffer(rawBody)
      ? JSON.parse(rawBody.toString("utf8"))
      : rawBody;
  } catch (err) {
    console.error("Stripe webhook body is not valid JSON");
    res.sendStatus(400);
    return null;
  }
}

webhooks.post(
  "/",
  parser.raw({ type: "application/json" }),
  async function (req, res) {
    const event = verifyStripeEvent(req, res);

    // verifyStripeEvent has already sent a response if it returned null.
    if (!event) return;

    let claimed;

    try {
      claimed = await stripeEvents.claim(event.id);
    } catch (err) {
      console.error("Failed to claim Stripe event", event.id, err);
      return res.sendStatus(503);
    }

    // A repeat delivery of this event
    if (!claimed) return res.sendStatus(200);

    let status;

    // A throw still answers, and releases the claim so Stripe's retry runs
    try {
      status = await handleEvent(event);
    } catch (err) {
      console.error("Failed to handle Stripe event", event.id, err);
      status = 503;
    }

    try {
      if (status >= 500) await stripeEvents.release(event.id);
      else await stripeEvents.done(event.id);
    } catch (err) {
      console.error("Failed to record Stripe event", event.id, err);
    }

    res.sendStatus(status);
  }
);

// Handles a verified event. Resolves to the HTTP status to answer Stripe
// with: Stripe retries anything but a 2xx.
async function handleEvent(event) {
  if (!event.type) {
    console.error("Stripe webhook missing event type");
    return 400;
  }

  const event_data = event.data && event.data.object;

  if (
    event.type === UPDATED_SUBSCRIPTION ||
    event.type === DELETED_SUBSCRIPTION
  ) {
    if (!event_data || !event_data.customer || !event_data.id) {
      console.error("Stripe subscription event missing identifiers");
      return 400;
    }
  }

  // A customer's subscription was changed, save changed info
  if (
    event.type === UPDATED_SUBSCRIPTION ||
    event.type === DELETED_SUBSCRIPTION
  ) {
    const stripe = getStripeClient();

    if (!stripe || !stripe.subscriptions || !stripe.subscriptions.retrieve) {
      console.error(NO_STRIPE_CLIENT);
      return 500;
    }

    let subscription;

    // A deleted subscription has ended, which retrieveSubscription treats
    // as missing. Read it anyway, so the account closes now rather than
    // staying open on the stored copy (update_subscription).
    const retrieve =
      event.type === DELETED_SUBSCRIPTION
        ? stripeClients.retrieveEndedSubscription
        : stripeClients.retrieveSubscription;

    try {
      subscription = await retrieve(event_data.customer, event_data.id);
    } catch (err) {
      console.error("Failed to retrieve Stripe subscription", err);
      return failureStatus(err);
    }

    if (!subscription) {
      console.error("Failed to retrieve Stripe subscription");
      return 503;
    }

    // Only a cancellation closes an account. A subscription that expired
    // before its first payment (a restart whose 3D Secure was abandoned)
    // never replaced the stored one.
    if (
      event.type === DELETED_SUBSCRIPTION &&
      subscription.status !== "canceled"
    )
      return 200;

    // Deleting an account deletes its Stripe customer, which ends the
    // subscription while the account's sites are still being removed. That
    // account is going, not closing: no closure, and no closure email.
    if (event.type === DELETED_SUBSCRIPTION) {
      try {
        const customer = await stripe.customers.retrieve(event_data.customer);
        if (customer && customer.deleted) return 200;
      } catch (err) {
        console.error("Failed to retrieve Stripe customer", err);
        return failureStatus(err);
      }
    }

    try {
      await update_subscription(event_data.customer, subscription);
    } catch (updateErr) {
      console.error("Failed to update subscription", updateErr);
      return failureStatus(updateErr);
    }

    return 200;
  }

  if (event.type === PAYMENT_ACTION_REQUIRED) {
    if (!event_data || !event_data.id) {
      console.error("Stripe invoice event missing identifiers");
      return 400;
    }

    try {
      await paymentActionRequired(event);
    } catch (err) {
      console.error("Failed to handle an invoice needing confirmation", err);
      return failureStatus(err);
    }

    return 200;
  }

  // A customer's payment methods changed, either through this app or
  // directly on Stripe (e.g. Radar auto-updating an expiring card, or a
  // change made from the Stripe dashboard) - refresh our cached list.
  if (PAYMENT_METHOD_EVENTS.indexOf(event.type) !== -1) {
    // customer.updated events are the customer object itself; the others
    // carry the customer id in event_data.customer. A detached payment
    // method's event no longer has a customer on it at all (Stripe clears
    // it before sending the event), so a detach performed directly on the
    // Stripe dashboard - as opposed to through this app, which always
    // refreshes its own cache right after detaching - has no reliable way
    // to be resolved back to a Blot user from this event alone. Properly
    // closing that gap would need a paymentMethodId -> uid index maintained
    // alongside the customer/paypal ones in models/user; until then, a
    // dashboard-side removal can leave a stale entry (and any expiry
    // warning) in user.paymentMethods until the next sync.
    const customerId =
      event.type === "customer.updated"
        ? event_data && event_data.id
        : event_data && event_data.customer;

    if (!customerId) return 200;

    let user;

    try {
      user = await User.getByCustomerId(customerId);
    } catch (err) {
      console.error("Failed to look up user by customer id", err);
      return 503;
    }

    // Not a Blot customer (or Radar touched a card on some other
    // Stripe object entirely) - nothing for us to do.
    if (!user) return 200;

    try {
      await syncPaymentMethods(user);
    } catch (err) {
      console.error("Failed to sync payment methods", err);
      return 503;
    }

    return 200;
  }

  return 200;
}

// Saves the Stripe subscription on its user, then emails them about the
// change and disables or re-enables their account if it calls for that.
// The emails go out only once the save has worked, so a failed save that
// Stripe retries doesn't send them twice. Resolves to the model's changes.
async function update_subscription(customer_id, subscription) {
  if (!subscription) throw new Error(NO_SUBSCRIPTION);

  const user = await User.getByCustomerId(customer_id);

  if (!user) throw new Error(NO_USER);

  const previousSubscription = user.subscription || {};
  const wasDisabled = user.isDisabled;

  // An ended subscription that isn't the one stored (one replaced by a new
  // subscription, as a restart does) says nothing about the account
  if (
    subscription.status === "canceled" &&
    previousSubscription.id &&
    previousSubscription.id !== subscription.id
  )
    return;

  // Nor does one the customer has left for PayPal, which keeps the account
  // open (subscriptionLifecycle.paypalTakesOver): store it, nothing more
  if (
    subscription.status === "canceled" &&
    subscriptionLifecycle.paypalTakesOver(user)
  )
    return await User.set(user.uid, { subscription: subscription });
  const shouldDisable =
    subscriptionLifecycle.shouldDisableFromStripeSubscription(subscription);

  // Only when the subscription falls overdue, not on every update while it
  // is: changing the card on the overdue payment page updates a past_due
  // subscription moments before the page pays it, and must not tell the
  // customer their card was declined. A customer who has already cancelled
  // still gets Stripe's retries of the unpaid renewal invoice, each of which
  // can report past_due; they have been told their cancellation went
  // through, so don't chase them.
  const wasOverdue =
    previousSubscription.id === subscription.id &&
    (previousSubscription.status === "past_due" ||
      previousSubscription.status === "unpaid");

  const overdue =
    subscription.status === "past_due" &&
    !wasOverdue &&
    !subscription.pause_collection &&
    !subscription.cancel_at_period_end;

  // A renewal waiting for the customer's bank to confirm it also leaves
  // the subscription past_due. Their card wasn't declined, so ask them to
  // confirm the payment rather than telling them it failed.
  // If Stripe can't say, fall back to OVERDUE rather than failing the save.
  let confirmInvoice = null;

  if (overdue) {
    try {
      confirmInvoice = await invoiceAwaitingAuthentication(subscription.id);
    } catch (err) {
      console.error("Failed to read the open invoices of", user.uid, err);
    }
  }

  const recovered =
    subscription.status === "active" &&
    (previousSubscription.status === "past_due" ||
      previousSubscription.status === "unpaid");

  const updates = { subscription: subscription };
  let handler = function () {
    return User.set(user.uid, updates);
  };

  // Change blog availability only on an account transition: individual
  // blogs can also be disabled deliberately by an administrator. The model
  // saves the account flag last so failed transitions remain retryable.
  // Never auto re-enable a subscription with collection paused - an admin
  // paused it on purpose (see scripts/user/pause-account.js), and a
  // reactivation-looking webhook shouldn't undo that.
  if (shouldDisable && !user.isDisabled) {
    handler = function () {
      return User.disable(user, updates);
    };
  } else if (
    !shouldDisable &&
    subscription.status === "active" &&
    !subscription.pause_collection &&
    user.isDisabled
  ) {
    handler = function () {
      return User.enable(user, updates);
    };
  }

  const changes = await handler();

  if (subscription.status === "canceled" && wasDisabled)
    email.ALREADY_CANCELLED(user.uid);

  if (subscription.status === "canceled" && !wasDisabled)
    email.CLOSED(user.uid);

  if (confirmInvoice) await sendConfirmPayment(user, confirmInvoice);
  else if (overdue)
    email.OVERDUE(user.uid, { dates: deletionDates.overdue(null) });

  if (recovered) await emailRecovered(user.uid, subscription.id);

  return changes;
}

module.exports = webhooks;
module.exports.update_subscription = update_subscription;
// For specs, which can also use helper/stripe's _set directly
module.exports._setStripeClient = function (client) {
  stripeClients._set({ client: client });
};
module.exports._resetStripeClient = function () {
  stripeClients._set({ client: null });
};
