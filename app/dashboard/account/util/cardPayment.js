// Card payments that can ask for 3D Secure.
//
// The card forms send a PaymentMethod id (pm_...) made by Stripe.js
// (js/account-card-form.js). The server charges it on-session. When the
// bank wants the customer to authenticate, Stripe leaves the payment in
// requires_action: we render confirm-payment.html, whose script runs 3D
// Secure as an overlay on Blot's own page, then posts the intent's id back
// to the form's own URL, and the route finishes the job with finish*().
//
// Blot owns the checkout (#3096): never send people to a Stripe-hosted page.

const config = require("../../../config");
const stripeClients = require("../../../helper/stripe");

function client() {
  const stripe = stripeClients.client();
  if (!stripe) throw new Error("Stripe is not configured");
  return stripe;
}

function paymentMethodFrom(body) {
  const id = body && body.paymentMethod;

  if (typeof id !== "string" || id.indexOf("pm_") !== 0)
    throw new Error("No card details submitted");

  return id;
}

// The id of an intent posted back by confirm-payment.html, or null
function returnedIntent(body, prefix) {
  const id = body && body.intent;
  return typeof id === "string" && id.indexOf(prefix) === 0 ? id : null;
}

// Stripe's own words for a refused payment are written for the person
// paying, so they are shown as they are ("Your card has insufficient
// funds."). The error's userMessage says so to the routes
function declined(message) {
  const err = new Error(message || "Your card was declined. Try another card.");
  err.userMessage = true;
  return err;
}

// What to tell the person paying about an intent's error. A card_error's
// message is written for them; others, such as a failed 3D Secure check,
// are written for developers ("The provided PaymentMethod has failed
// authentication...")
function customerMessage(error) {
  if (!error) return null;
  if (
    error.code === "payment_intent_authentication_failure" ||
    error.code === "setup_intent_authentication_failure"
  )
    return "Your bank didn't confirm the payment. Try again, or use another card.";
  return error.type === "card_error" ? error.message : null;
}

// The error for an intent Stripe says has failed. paymentFailed tells it
// apart from not being able to read the intent at all.
function intentError(intent) {
  const error = intent.last_payment_error || intent.last_setup_error;
  const err = declined(customerMessage(error));
  err.paymentFailed = true;
  return err;
}

// Renders the page that runs 3D Secure for a PaymentIntent or SetupIntent
function confirm(res, intent, options) {
  res.render("dashboard/account/confirm-payment", {
    title: "Confirm your payment",
    breadcrumb: "Confirm your payment",
    stripe_key: config.stripe.key,
    clientSecret: intent.client_secret,
    intentId: intent.id,
    intentType: intent.object === "setup_intent" ? "setup" : "payment",
    setup: intent.object === "setup_intent",
    action: options.action,
  });
}

function requiresAction(intent) {
  return (
    intent &&
    (intent.status === "requires_action" ||
      intent.status === "requires_source_action")
  );
}

function succeeded(intent) {
  return (
    intent && (intent.status === "succeeded" || intent.status === "processing")
  );
}

// Makes a new card the one Stripe charges, for the customer and for their
// subscription, which may name an older card that would win otherwise
async function attachAsDefault(customer, paymentMethod, subscription) {
  const stripe = client();

  await stripe.paymentMethods.attach(paymentMethod, { customer: customer });

  await stripe.customers.update(customer, {
    invoice_settings: { default_payment_method: paymentMethod },
  });

  if (subscription)
    await stripe.subscriptions.update(subscription, {
      default_payment_method: paymentMethod,
    });
}

// Pays an open invoice on-session. Resolves to null once paid, or to the
// PaymentIntent when the bank wants 3D Secure first.
async function payInvoice(invoiceId, paymentMethod) {
  const stripe = client();
  const options = { off_session: false };

  if (paymentMethod) options.payment_method = paymentMethod;

  try {
    await stripe.invoices.pay(invoiceId, options);
    return null;
  } catch (err) {
    if (err.code !== "invoice_payment_intent_requires_action") throw err;
  }

  const invoice = await stripe.invoices.retrieve(invoiceId, {
    expand: ["payments.data.payment.payment_intent"],
  });

  const intent = stripeClients.invoicePaymentIntent(invoice);

  if (requiresAction(intent)) return intent;

  throw declined();
}

// The invoices a customer still owes, oldest first. One whose payment is
// under way (stripeClients.invoiceProcessing) isn't charged again.
async function unpaidInvoices(customer) {
  const invoices = await client().invoices.list({
    customer: customer,
    limit: 100,
    expand: ["data.payments"],
  });

  return (await stripeClients.owedInvoices(invoices.data)).reverse();
}

// Pays every invoice the customer owes. Resolves to null once all are paid,
// or to the PaymentIntent of the first one that needs 3D Secure.
async function payUnpaidInvoices(customer, paymentMethod) {
  for (const invoice of await unpaidInvoices(customer)) {
    const intent = await payInvoice(invoice.id, paymentMethod);
    if (intent) return intent;
  }

  return null;
}

// A PaymentIntent posted back from confirm-payment.html, checked against
// the customer it should belong to
async function returnedPaymentIntent(id, customer) {
  const intent = await client().paymentIntents.retrieve(id);

  if (intent.customer !== customer)
    throw new Error("That payment belongs to another account");

  if (!succeeded(intent)) throw intentError(intent);

  return intent;
}

// Saves a card for future renewals, with 3D Secure when the bank wants it.
// Resolves to null once saved, or to the SetupIntent that needs 3D Secure.
async function setupCard(customer, paymentMethod) {
  const intent = await client().setupIntents.create({
    customer: customer,
    payment_method: paymentMethod,
    // 2026-11-18.endive refuses payment_method_types. The card is already
    // chosen, so rule out payment methods that redirect.
    automatic_payment_methods: { enabled: true, allow_redirects: "never" },
    usage: "off_session",
    confirm: true,
  });

  if (intent.status === "succeeded") return null;
  if (requiresAction(intent)) return intent;

  throw intentError(intent);
}

// A SetupIntent posted back from confirm-payment.html. Resolves to the id of
// the card it saved.
async function returnedSetupIntent(id, customer) {
  const intent = await client().setupIntents.retrieve(id);

  if (intent.customer !== customer)
    throw new Error("That card belongs to another account");

  if (intent.status !== "succeeded") throw intentError(intent);

  return intent.payment_method;
}

// The subscription in the shape stored on the user. Stripe marks it active
// moments after its first invoice is paid, so wait briefly for that.
async function storedSubscription(customer, subscription) {
  let latest;

  for (let attempt = 0; attempt < 5; attempt++) {
    latest = await stripeClients.retrieveSubscription(customer, subscription);

    if (latest.status !== "incomplete") return stripeClients.toStored(latest);

    await new Promise(function (resolve) {
      setTimeout(resolve, 500);
    });
  }

  return stripeClients.toStored(latest);
}

// A new Stripe customer whose default is the card the form sent.
// requestOptions can carry an idempotencyKey, so the same form sent twice
// makes one customer
async function createCustomer(email, paymentMethod, requestOptions) {
  return client().customers.create(
    {
      email: email,
      description: "Blot subscription",
      payment_method: paymentMethod,
      invoice_settings: { default_payment_method: paymentMethod },
    },
    requestOptions
  );
}

// Undoes a subscription (and a customer made for it) whose first payment
// failed. Stripe cancels an incomplete subscription itself after a day, so
// a failure here only leaves an orphan behind.
async function discard(pending) {
  const stripe = client();

  try {
    if (pending.subscription)
      await stripe.subscriptions.cancel(pending.subscription);
    if (pending.newCustomer) await stripe.customers.del(pending.customer);
  } catch (err) {
    console.error("Failed to discard an unpaid subscription", err);
  }
}

// A payment this session left on the confirm page. Resolves to its
// subscription (stored shape) when the customer paid it after all, since
// they may have finished 3D Secure without the page posting back, or to
// null once it is out of the way: discarded while still unpaid, or already
// cancelled. Rejects if Stripe can't say which, so nothing is lost.
async function resumeOrDiscard(pending, flow) {
  const subscription = pending.subscription
    ? await client().subscriptions.retrieve(pending.subscription)
    : await createdFor(pending);

  // Nothing was made for this customer after all
  if (!subscription) {
    await discard(pending);
    return null;
  }

  pending.subscription = subscription.id;

  // Its first payment may have gone through a moment before Stripe marks
  // the subscription active: only one whose payment hasn't is discarded
  if (subscription.status === "incomplete") {
    const invoice = subscription.latest_invoice;
    const invoiceId =
      typeof invoice === "string" ? invoice : invoice && invoice.id;
    const intent = invoiceId
      ? await firstPaymentIntent(
          await client().invoices.retrieve(invoiceId, { expand: ["payments"] })
        )
      : null;

    if (!succeeded(intent)) {
      await discard(pending);
      return null;
    }

    // Paid: storedSubscription waits for Stripe to mark it active
    return pending.flow === flow
      ? storedSubscription(pending.customer, pending.subscription)
      : null;
  }

  const paid =
    subscription.status === "active" || subscription.status === "trialing";

  if (paid && pending.flow === flow)
    return storedSubscription(pending.customer, pending.subscription);

  return null;
}

// The subscription made for a pending payment whose create failed without
// saying whether Stripe made it (a dropped connection), or null
async function createdFor(pending) {
  const list = await client().subscriptions.list({
    customer: pending.customer,
    status: "all",
    limit: 1,
  });
  return (list && list.data && list.data[0]) || null;
}

// Errors that say Stripe made nothing: the card was refused, or the
// request itself was refused. After any other (a dropped connection, a
// Stripe error, the same request still running) a subscription may exist,
// perhaps paid, so it is kept for the next attempt to resume or discard
function nothingCreated(err) {
  return (
    !!err &&
    (err.type === "StripeCardError" || err.type === "StripeInvalidRequestError")
  );
}

// Starts a subscription paid by a card already attached as the customer's
// default. Resolves to the subscription (stored shape) once paid. When the
// first payment needs 3D Secure, keeps what finishSubscription needs in the
// session, renders confirm-payment.html and resolves to null. A declined
// payment discards the subscription, and the customer when newCustomer is
// set, and rejects.
//
// options: { flow, customer, newCustomer, plan, currency, quantity,
// paymentMethod, idempotencyKey, keep }, where plan is a Stripe Price or
// Plan id, currency the one to charge (a multi-currency Price charges USD
// without it), and keep holds anything else the route needs to finish.
// With an idempotencyKey, the same request sent twice starts one
// subscription: Stripe answers the second with the first's result
async function startSubscription(req, res, options) {
  const pending = {
    keep: options.keep || {},
    flow: options.flow,
    customer: options.customer,
    newCustomer: !!options.newCustomer,
    idempotencyKey: options.idempotencyKey || null,
  };

  // A payment this session left on the confirm page before starting again.
  // If the customer paid it after all, finish that one rather than start
  // a second subscription, and drop the customer this attempt made.
  let abandoned = req.session && req.session.pendingSubscription;

  // The same request sent again (a double click whose second request saw
  // the first's session, or the form resent after 3D Secure) is this
  // payment, not an abandoned one, so it is never discarded. Stripe would
  // answer its create with the first answer, which may be out of date: a
  // payment confirmed since is read as it is now and finished.
  if (
    abandoned &&
    options.idempotencyKey &&
    abandoned.idempotencyKey === options.idempotencyKey
  ) {
    const current = abandoned.subscription
      ? await client().subscriptions.retrieve(abandoned.subscription)
      : await createdFor(abandoned);

    if (
      current &&
      (current.status === "active" || current.status === "trialing")
    ) {
      // Cleared only once it's read: if the read fails, the next try
      // still finds this payment rather than starting another
      const resent = await storedSubscription(abandoned.customer, current.id);
      delete req.session.pendingSubscription;
      return resent;
    }

    abandoned = null;
  }

  if (abandoned) {
    const resumed = await resumeOrDiscard(abandoned, options.flow);

    delete req.session.pendingSubscription;

    if (resumed) {
      if (options.newCustomer && options.customer !== abandoned.customer)
        await discard({ customer: options.customer, newCustomer: true });
      return resumed;
    }
  }

  let subscription;

  const params = {
    customer: options.customer,
    items: [{ price: options.plan, quantity: options.quantity }],
    default_payment_method: options.paymentMethod,
    payment_behavior: "allow_incomplete",
    // API versions since 2025-09-30 make new subscriptions flexible by
    // default. Blot's existing subscriptions are all classic, so new ones
    // are too, until a switch is decided and tested on its own (#3096)
    billing_mode: { type: "classic" },
    expand: ["latest_invoice.payments"],
  };

  if (options.currency) params.currency = options.currency;

  try {
    subscription = await client().subscriptions.create(
      params,
      options.idempotencyKey
        ? { idempotencyKey: options.idempotencyKey }
        : undefined
    );
  } catch (err) {
    if (nothingCreated(err)) await discard(pending);
    else if (req.session) req.session.pendingSubscription = pending;
    throw err;
  }

  pending.subscription = subscription.id;

  if (subscription.status === "active" || subscription.status === "trialing") {
    // Kept until the read succeeds, so a retry resumes this paid
    // subscription rather than charging for another
    req.session.pendingSubscription = pending;

    const stored = await storedSubscription(options.customer, subscription.id);

    delete req.session.pendingSubscription;

    return stored;
  }

  let intent;

  try {
    intent = await firstPaymentIntent(subscription.latest_invoice);
  } catch (err) {
    await discard(pending);
    throw err;
  }

  if (requiresAction(intent)) {
    req.session.pendingSubscription = pending;
    confirm(res, intent, { action: req.originalUrl });
    return null;
  }

  // Paid after all: a replayed create's subscription whose payment was
  // confirmed since. Never discarded
  if (succeeded(intent)) {
    req.session.pendingSubscription = pending;
    const paid = await storedSubscription(options.customer, subscription.id);
    delete req.session.pendingSubscription;
    return paid;
  }

  await discard(pending);
  throw intent ? intentError(intent) : declined();
}

// The PaymentIntent of a new subscription's first invoice, or null. The
// invoice names it in its payments, which can't be expanded that deep from
// the subscription, so it is read on its own.
async function firstPaymentIntent(invoice) {
  const intent = stripeClients.invoicePaymentIntent(invoice);
  if (!intent || typeof intent === "object") return intent;
  return client().paymentIntents.retrieve(intent);
}

// Finishes a subscription whose first payment needed 3D Secure, once
// confirm-payment.html posts the PaymentIntent back. Resolves to the
// subscription (stored shape). A failed payment discards it and rejects.
async function finishSubscription(req, flow, intentId) {
  const pending = req.session && req.session.pendingSubscription;

  if (!pending || pending.flow !== flow) {
    const expired = new Error("Your payment took too long. Please try again.");
    expired.userMessage = true;
    throw expired;
  }

  try {
    await returnedPaymentIntent(intentId, pending.customer);
  } catch (err) {
    // Only a payment Stripe says failed is discarded. If its status
    // couldn't be read, the customer may have paid: keep it so posting
    // the confirm page again can finish it.
    if (err.paymentFailed) {
      delete req.session.pendingSubscription;
      await discard(pending);
    }
    throw err;
  }

  // Cleared only once the subscription is read, so a failed read can be
  // retried by posting the confirm page again
  const subscription = await storedSubscription(
    pending.customer,
    pending.subscription
  );

  delete req.session.pendingSubscription;

  return subscription;
}

// Voids an invoice if it's still open: a raise the customer didn't pay for.
// Voiding it drops the change it was waiting on. A failure is logged, since
// Stripe voids it anyway when the change expires, about a day later.
async function voidIfOpen(invoiceId) {
  if (!invoiceId) return;

  try {
    const invoice = await client().invoices.retrieve(invoiceId);
    if (invoice.status === "open")
      await client().invoices.voidInvoice(invoiceId);
  } catch (err) {
    console.error("Failed to void an unpaid invoice", invoiceId, err);
  }
}

// Raises the number of sites a Stripe subscription pays for, and charges now
// for the rest of the current period (proration_behavior "always_invoice").
// The change waits on that payment (payment_behavior "pending_if_incomplete"):
// Stripe applies it once the prorated invoice is paid, and drops it if the
// invoice is voided or the change expires after about a day. Checked in the
// Billing upgrade sandbox, for classic subscriptions and those set to cancel.
//
// Resolves to the subscription (stored shape) once paid, or when nothing was
// due. When the bank wants 3D Secure, keeps what finishQuantity needs in the
// session, renders confirm-payment.html and resolves to null. A declined
// payment voids the invoice, so nothing changes, and rejects.
//
// options: { flow, subscription, quantity, keep }, where subscription is the
// one stored on the user and keep holds anything else the route needs to
// finish, such as the form the customer sent.
async function raiseQuantity(req, res, options) {
  const subscription = options.subscription;

  // A raise this session left on the confirm page: its invoice is dropped
  // before another is made. Had the customer paid it after all, the
  // subscription already has the quantity, and this raise charges nothing.
  const abandoned = req.session && req.session.pendingQuantity;

  if (abandoned) {
    await voidIfOpen(abandoned.invoice);
    delete req.session.pendingQuantity;
  }

  const updated = await client().subscriptions.update(subscription.id, {
    ...stripeClients.itemChange(subscription, { quantity: options.quantity }),
    proration_behavior: "always_invoice",
    payment_behavior: "pending_if_incomplete",
    expand: stripeClients.STORED_EXPAND,
  });

  // Paid, or nothing to pay: Stripe applied the change at once
  if (!updated.pending_update) return stripeClients.toStored(updated);

  const pending = {
    flow: options.flow,
    customer: subscription.customer,
    subscription: subscription.id,
    quantity: options.quantity,
    invoice: idOf(updated.latest_invoice),
    keep: options.keep || {},
  };

  let intent;

  try {
    intent = await firstPaymentIntent(
      await client().invoices.retrieve(pending.invoice, {
        expand: ["payments.data.payment.payment_intent"],
      })
    );
  } catch (err) {
    await voidIfOpen(pending.invoice);
    throw err;
  }

  if (requiresAction(intent)) {
    req.session.pendingQuantity = pending;
    confirm(res, intent, { action: req.originalUrl });
    return null;
  }

  if (succeeded(intent)) return appliedQuantity(pending);

  await voidIfOpen(pending.invoice);
  throw intent ? intentError(intent) : declined();
}

// The subscription once Stripe has applied a raise whose invoice is paid.
// Stripe applies it as the invoice is paid, so this waits only briefly.
// Rejects if it still hasn't, rather than create a site that isn't paid for.
async function appliedQuantity(pending) {
  const invoice = await client().invoices.retrieve(pending.invoice);

  if (invoice.status !== "paid" || invoice.customer !== pending.customer)
    throw new Error("Your payment for the new site hasn't gone through yet");

  let latest;

  for (let attempt = 0; attempt < 5; attempt++) {
    latest = await stripeClients.retrieveSubscription(
      pending.customer,
      pending.subscription
    );

    const item = stripeClients.item(latest);
    const quantity = item ? item.quantity : latest.quantity;

    if (!latest.pending_update && quantity >= pending.quantity)
      return stripeClients.toStored(latest);

    await new Promise(function (resolve) {
      setTimeout(resolve, 500);
    });
  }

  throw new Error(
    "Your payment went through but your subscription hasn't changed yet. Please try again in a minute."
  );
}

// Finishes a raise whose payment needed 3D Secure, once confirm-payment.html
// posts the PaymentIntent back. Resolves to the subscription (stored shape).
// A failed payment voids the invoice and rejects.
async function finishQuantity(req, flow, intentId) {
  const pending = req.session && req.session.pendingQuantity;

  if (!pending || pending.flow !== flow) {
    const expired = new Error("Your payment took too long. Please try again.");
    expired.userMessage = true;
    throw expired;
  }

  try {
    await returnedPaymentIntent(intentId, pending.customer);
  } catch (err) {
    // Only a payment Stripe says failed is dropped. If its status couldn't
    // be read, the customer may have paid: keep it so posting the confirm
    // page again can finish it.
    if (err.paymentFailed) {
      delete req.session.pendingQuantity;
      await voidIfOpen(pending.invoice);
    }
    throw err;
  }

  // The invoice itself must be paid, whichever intent was posted back.
  // Cleared only once that's read, so a failed read can be retried.
  const subscription = await appliedQuantity(pending);

  delete req.session.pendingQuantity;

  return subscription;
}

// The form a raise left on the confirm page kept, or null
function pendingQuantityForm(req, flow) {
  const pending = req.session && req.session.pendingQuantity;
  return pending && pending.flow === flow ? pending.keep : null;
}

function idOf(value) {
  return value && typeof value === "object" ? value.id : value;
}

module.exports = {
  client: client,
  raiseQuantity: raiseQuantity,
  finishQuantity: finishQuantity,
  pendingQuantityForm: pendingQuantityForm,
  paymentMethodFrom: paymentMethodFrom,
  returnedIntent: returnedIntent,
  confirm: confirm,
  attachAsDefault: attachAsDefault,
  payUnpaidInvoices: payUnpaidInvoices,
  returnedPaymentIntent: returnedPaymentIntent,
  setupCard: setupCard,
  returnedSetupIntent: returnedSetupIntent,
  createCustomer: createCustomer,
  startSubscription: startSubscription,
  finishSubscription: finishSubscription,
};
