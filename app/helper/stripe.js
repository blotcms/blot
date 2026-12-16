// Blot's Stripe clients, made in one place, and the helpers that read
// Stripe's objects whichever API version rendered them (#3096).
//
// client() is pinned to API_VERSION, so the account's default API version
// (still 2011-11-17) never applies. It resolves to null when no secret is
// configured. The webhook endpoint must be pinned to the same version.

const config = require("../config");
const Stripe = require("stripe");

const API_VERSION = "2026-11-18.endive";

let stripeClient = null;

// Set by specs through _set
let fakes = {};

function configured() {
  return !!(config.stripe && config.stripe.secret);
}

function client() {
  if (fakes.client) return fakes.client;
  if (stripeClient) return stripeClient;
  if (!configured()) return null;

  stripeClient = new Stripe(config.stripe.secret, {
    apiVersion: API_VERSION,
  });

  return stripeClient;
}

// The subscription's one item: Blot's subscriptions have one, for its plan
// and as many sites as the customer pays for
function item(subscription) {
  return (
    (subscription &&
      subscription.items &&
      Array.isArray(subscription.items.data) &&
      subscription.items.data[0]) ||
    null
  );
}

// A customer's subscription, as the endpoint under the customer that Blot
// used to read it from gave it: one that has ended, or isn't the
// customer's, is missing. Checked in the sandbox: on 2011-11-17 that
// endpoint, like every other, answers 404 for a cancelled subscription,
// where the current API version returns it with the status "canceled". So
// this rejects the way Stripe did, and everything that reads a
// subscription through it, the webhook included, behaves as before.
const ENDED = ["canceled", "incomplete_expired"];

async function retrieveSubscription(customer, id, stripe) {
  return await retrieve(customer, id, stripe, false);
}

// The same, but one that has ended is returned too, with its status
// "canceled" or "incomplete_expired": for the webhook to store when Stripe
// says a subscription was deleted
async function retrieveEndedSubscription(customer, id, stripe) {
  return await retrieve(customer, id, stripe, true);
}

async function retrieve(customer, id, stripe, ended) {
  // The Price's currency_options say what it charges in each currency,
  // which toStored keeps for the subscription's own
  const subscription = await (stripe || client()).subscriptions.retrieve(id, {
    expand: STORED_EXPAND,
  });

  if (
    subscription &&
    ((customer && subscription.customer !== customer) ||
      (!ended && ENDED.indexOf(subscription.status) !== -1))
  ) {
    const err = new Error("No such subscription: '" + id + "'");
    err.type = "StripeInvalidRequestError";
    err.code = "resource_missing";
    err.param = "id";
    err.statusCode = 404;
    throw err;
  }

  return subscription;
}

// The parameters that change the stored subscription's plan or quantity:
// through its item when Blot knows its id, as the API prefers, otherwise
// through the top-level parameters, which it still accepts
function itemChange(subscription, change) {
  const first = item(subscription);

  if (!first || !first.id) return Object.assign({}, change);

  const itemParams = { id: first.id };

  if (change.plan !== undefined) itemParams.price = change.plan;
  if (change.quantity !== undefined) itemParams.quantity = change.quantity;

  return { items: [itemParams] };
}

// The subscription as Blot stores it on the user. Since API version
// 2025-03-31 a subscription keeps its billing period on its items, not on
// itself, and the current reference documents plan and quantity only on
// items too. Blot's subscriptions have one item, so those fields are copied
// from it to the top level, where every reader of user.subscription looks
// for them. Fields already at the top level are kept, so a subscription in
// an older shape comes back unchanged, as the same object.
//
// The copies can go once the readers take them from the items or from the
// price list (steps 4 and 6 of #3096).
const ITEM_FIELDS = [
  "plan",
  "quantity",
  "current_period_start",
  "current_period_end",
];

// What to expand on a subscription Stripe returns that will be stored: the
// Price's amount in every currency, which toStored trims to the
// subscription's own. Without it, a Price whose lookup_key has moved to a
// newer one can't say what it charges in a currency other than USD
// (models/plans fromStripe)
const STORED_EXPAND = ["items.data.price.currency_options"];

function toStored(subscription) {
  if (!subscription || typeof subscription !== "object") return subscription;

  subscription = trimCurrencyOptions(subscription);

  const first = item(subscription);

  if (!first) return subscription;

  const missing = ITEM_FIELDS.filter(function (field) {
    return (
      (subscription[field] === undefined || subscription[field] === null) &&
      first[field] !== undefined &&
      first[field] !== null
    );
  });

  if (!missing.length) return subscription;

  const stored = Object.assign({}, subscription);

  missing.forEach(function (field) {
    stored[field] = first[field];
  });

  return stored;
}

// A multi-currency Price lists what it charges in every currency (when
// currency_options is expanded). Only the subscription's own currency
// matters to Blot, so the stored copy keeps just that one.
function trimCurrencyOptions(subscription) {
  const first = item(subscription);
  const price = first && first.price;
  const options = price && price.currency_options;

  if (!options || typeof options !== "object") return subscription;

  const currency = String(subscription.currency || price.currency || "");
  const keys = Object.keys(options);

  if (keys.length === 1 && keys[0] === currency) return subscription;

  const trimmed = {};
  if (options[currency]) trimmed[currency] = options[currency];

  const items = Object.assign({}, subscription.items, {
    data: [
      Object.assign({}, first, {
        price: Object.assign({}, price, { currency_options: trimmed }),
      }),
    ].concat(subscription.items.data.slice(1)),
  });

  return Object.assign({}, subscription, { items: items });
}

// The id of the Stripe Price a new subscription to this plan (from
// models/plans) starts on: the active Price holding the plan's lookup_key,
// which charges every currency of the price list through its
// currency_options. Pass the plan's currency to subscriptions.create too, or
// Stripe charges USD.
//
// Until scripts/billing/stripe.js has created the Prices, USD falls back to
// the plan's legacy Plan id (monthly_6), the same price, so sign-ups keep
// working. Other currencies have no fallback and reject.
const PRICE_TTL_MS = 10 * 60 * 1000;
let priceIds = {};

async function priceFor(plan) {
  if (!plan) throw new Error("No plan to price");

  const key = plan.stripe && plan.stripe.lookup_key;
  const cached = key && priceIds[key];
  let id = cached && cached.expires > Date.now() ? cached.id : null;

  if (key && !id) {
    const prices = await client().prices.list({
      lookup_keys: [key],
      active: true,
      limit: 1,
    });

    const price = prices && prices.data && prices.data[0];

    if (price && price.lookup_key === key) {
      id = price.id;
      priceIds[key] = { id: id, expires: Date.now() + PRICE_TTL_MS };
    }
  }

  if (id) return id;

  if (plan.currency === "usd" && plan.stripe && plan.stripe.plan) {
    console.warn(
      "Stripe has no active Price for " +
        key +
        ": using the Plan " +
        plan.stripe.plan
    );
    return plan.stripe.plan;
  }

  throw new Error(
    "Stripe has no active Price for " + key + " in " + plan.currency
  );
}

// Whether an invoice is not paid. API versions before 2025-03-31 say so with
// paid: false, later ones with a status other than "paid". A paid invoice
// always has the status "paid", so both say the same.
function invoiceUnpaid(invoice) {
  if (!invoice) return false;
  if (typeof invoice.paid === "boolean") return invoice.paid === false;
  return invoice.status !== "paid";
}

// Whether the customer owes an invoice: it is unpaid and Stripe can collect
// it. A draft hasn't been sent yet and a void one never will be, so neither
// is owed, nor can either be paid.
function invoiceOwed(invoice) {
  if (!invoiceUnpaid(invoice)) return false;
  return invoice.status !== "draft" && invoice.status !== "void";
}

// What to refund for a paid invoice, as refunds.create's parameters: its
// charge on API versions before 2025-03-31, otherwise the PaymentIntent of
// its paid payment, read from invoice.payments (expand it when listing).
// Null when the invoice names neither.
function invoiceRefundTarget(invoice) {
  if (!invoice) return null;
  if (invoice.charge) return { charge: idOf(invoice.charge) };

  const payments = (invoice.payments && invoice.payments.data) || [];

  const paid = payments.find(function (payment) {
    return payment && payment.status === "paid" && payment.payment;
  });

  const payment = paid && paid.payment;

  if (payment && payment.payment_intent)
    return { payment_intent: idOf(payment.payment_intent) };
  if (payment && payment.charge) return { charge: idOf(payment.charge) };

  // Not invoice.payment_intent: on older versions a paid invoice without a
  // charge was paid out of band, and has nothing to refund
  return null;
}

// The id of the subscription an invoice bills, which API versions since
// 2025-03-31 give under parent.subscription_details
function invoiceSubscription(invoice) {
  if (!invoice) return null;

  const details = invoice.parent && invoice.parent.subscription_details;
  const subscription =
    invoice.subscription || (details && details.subscription) || null;

  return subscription ? idOf(subscription) : null;
}

// The PaymentIntent of an invoice's latest payment attempt, from
// invoice.payments, which since 2025-03-31 replaces invoice.payment_intent.
// Expand "payments.data.payment.payment_intent" to get the object rather
// than its id. Null when the invoice has none.
function invoicePaymentIntent(invoice) {
  if (!invoice) return null;

  const payments = (invoice.payments && invoice.payments.data) || [];

  let latest = payments.find(function (payment) {
    return payment && payment.is_default && payment.payment;
  });

  latest = latest || payments[0];

  return (
    (latest && latest.payment && latest.payment.payment_intent) ||
    invoice.payment_intent ||
    null
  );
}

// Whether an open invoice's payment is already under way. A renewal charged
// to an Indian card under an e-mandate waits about 26 hours in
// "processing" after the bank tells the customer about it, and the invoice
// stays open meanwhile. It is being paid, not owed: paying it again could
// charge twice, and voiding it would cancel a payment about to succeed.
// List invoices with expand: ["data.payments"]: without invoice.payments
// there is nothing to go on, and the invoice counts as not under way.
async function invoiceProcessing(invoice) {
  if (!invoice || invoice.status !== "open") return false;

  let intent = invoicePaymentIntent(invoice);

  if (intent && typeof intent !== "object")
    intent = await client().paymentIntents.retrieve(intent);

  return !!intent && intent.status === "processing";
}

// The invoices in a list the customer owes: unpaid, collectable and not
// already being paid
async function owedInvoices(invoices) {
  const owed = [];

  for (const invoice of invoices || []) {
    if (invoiceOwed(invoice) && !(await invoiceProcessing(invoice)))
      owed.push(invoice);
  }

  return owed;
}

function idOf(value) {
  return value && typeof value === "object" ? value.id : value;
}

module.exports = {
  API_VERSION: API_VERSION,
  client: client,
  item: item,
  retrieveSubscription: retrieveSubscription,
  retrieveEndedSubscription: retrieveEndedSubscription,
  itemChange: itemChange,
  toStored: toStored,
  STORED_EXPAND: STORED_EXPAND,
  priceFor: priceFor,
  invoiceUnpaid: invoiceUnpaid,
  invoiceOwed: invoiceOwed,
  invoiceProcessing: invoiceProcessing,
  owedInvoices: owedInvoices,
  invoiceRefundTarget: invoiceRefundTarget,
  invoiceSubscription: invoiceSubscription,
  invoicePaymentIntent: invoicePaymentIntent,
};

// For specs: _set({ client }) fakes the client, _set({ client: null }) stops
// faking it, and _reset() also forgets the real one, so a changed
// config.stripe.secret takes effect
module.exports._set = function (clients) {
  if ("client" in clients) fakes.client = clients.client;
};

module.exports._reset = function () {
  fakes = {};
  stripeClient = null;
  priceIds = {};
};
