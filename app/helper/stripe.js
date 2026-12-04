// Blot's Stripe clients, made in one place, and the helpers that read
// Stripe's objects whichever API version rendered them (#3096).
//
// client() is pinned to API_VERSION. legacy() uses the account's default API
// version, 2011-11-17: the subscriptions stored on users come from it, so
// whatever reads or replaces a stored subscription uses it until every client
// is pinned to the same, current version. Both resolve to null when no secret
// is configured.

var config = require("config");
var createStripe = require("stripe");

var API_VERSION = "2020-08-27";

var pinnedClient = null;
var legacyClient = null;

// Set by specs through _set
var fakes = {};

function configured() {
  return !!(config.stripe && config.stripe.secret);
}

function client() {
  if (fakes.client) return fakes.client;
  if (pinnedClient) return pinnedClient;
  if (!configured()) return null;

  pinnedClient = createStripe(config.stripe.secret);
  pinnedClient.setApiVersion(API_VERSION);

  return pinnedClient;
}

function legacy() {
  if (fakes.legacy) return fakes.legacy;
  if (legacyClient) return legacyClient;
  if (!configured()) return null;

  legacyClient = createStripe(config.stripe.secret);

  return legacyClient;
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
var ITEM_FIELDS = [
  "plan",
  "quantity",
  "current_period_start",
  "current_period_end",
];

function toStored(subscription) {
  if (!subscription || typeof subscription !== "object") return subscription;

  var item =
    subscription.items &&
    Array.isArray(subscription.items.data) &&
    subscription.items.data[0];

  if (!item) return subscription;

  var missing = ITEM_FIELDS.filter(function (field) {
    return (
      (subscription[field] === undefined || subscription[field] === null) &&
      item[field] !== undefined &&
      item[field] !== null
    );
  });

  if (!missing.length) return subscription;

  var stored = Object.assign({}, subscription);

  missing.forEach(function (field) {
    stored[field] = item[field];
  });

  return stored;
}

// Whether an invoice is not paid. API versions before 2025-03-31 say so with
// paid: false, later ones with a status other than "paid". A paid invoice
// always has the status "paid", so both say the same.
function invoiceUnpaid(invoice) {
  if (!invoice) return false;
  if (typeof invoice.paid === "boolean") return invoice.paid === false;
  return invoice.status !== "paid";
}

// What to refund for a paid invoice, as refunds.create's parameters: its
// charge on API versions before 2025-03-31, otherwise the PaymentIntent of
// its paid payment, read from invoice.payments (expand it when listing).
// Null when the invoice names neither.
function invoiceRefundTarget(invoice) {
  if (!invoice) return null;
  if (invoice.charge) return { charge: idOf(invoice.charge) };

  var payments = (invoice.payments && invoice.payments.data) || [];

  var paid = payments.find(function (payment) {
    return payment && payment.status === "paid" && payment.payment;
  });

  var payment = paid && paid.payment;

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

  var details = invoice.parent && invoice.parent.subscription_details;
  var subscription =
    invoice.subscription || (details && details.subscription) || null;

  return subscription ? idOf(subscription) : null;
}

function idOf(value) {
  return value && typeof value === "object" ? value.id : value;
}

module.exports = {
  API_VERSION: API_VERSION,
  client: client,
  legacy: legacy,
  toStored: toStored,
  invoiceUnpaid: invoiceUnpaid,
  invoiceRefundTarget: invoiceRefundTarget,
  invoiceSubscription: invoiceSubscription,
};

// For specs: _set({ client, legacy }) fakes either client, _set({ client:
// null }) stops faking it, and _reset() stops faking both and forgets the
// real ones, so a changed config.stripe.secret takes effect
module.exports._set = function (clients) {
  if ("client" in clients) fakes.client = clients.client;
  if ("legacy" in clients) fakes.legacy = clients.legacy;
};

module.exports._reset = function () {
  fakes = {};
  pinnedClient = null;
  legacyClient = null;
};
