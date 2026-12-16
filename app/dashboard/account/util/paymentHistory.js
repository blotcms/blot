// A customer's past payments, newest first, for the Payments page: Stripe
// invoices, Stripe charges made without an invoice (extra sites added before
// invoices were used for them) and PayPal subscription transactions.
//
// Each payment links its Stripe invoice PDF when there is one. Never link
// hosted_invoice_url: Blot owns the checkout (#3096).

const config = require("../../../config");
const { LRUCache } = require("lru-cache");
const formatMoney = require("../../../helper/formatMoney");
const plans = require("../../../models/plans");

// "Dec 3, 2026", short enough for the table's first column on a phone
const shortDate = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});
const { getClient } = require("../../../models/user/syncPaymentMethods");

// Enough for decades of monthly renewals; stops a runaway loop
const MAX_STRIPE_PAGES = 10;
// Replaced PayPal subscriptions looked up (models/user's paypalPrevious)
const MAX_PAYPAL_PREVIOUS = 10;
const PAYPAL_TIMEOUT = 15 * 1000;
// PayPal needs a start time; accounts with no creation date look back this far
const PAYPAL_FALLBACK_RANGE = 5 * 365 * 24 * 60 * 60 * 1000;

// A Stripe list takes ~200ms per page and PayPal's longer, so the list is
// kept in memory for a few minutes. Its key is made from the subscriptions
// stored on the user in Redis, which every container reads, and which change
// when a renewal, an extra site or a cancellation goes through, so a new
// payment shows on the next view whichever container serves it.
const cache = new LRUCache({ max: 500, ttl: 5 * 60 * 1000 });

function cacheKey(user) {
  const subscription = user.subscription || {};
  const paypal = user.paypal || {};
  const lastPayPalPayment =
    paypal.billing_info &&
    paypal.billing_info.last_payment &&
    paypal.billing_info.last_payment.time;

  return [
    user.uid,
    subscription.customer,
    subscription.status,
    subscription.current_period_end,
    subscription.quantity,
    subscription.cancel_at_period_end,
    paypal.id,
    (user.paypalPrevious || []).join(","),
    paypal.status,
    lastPayPalPayment,
  ].join(":");
}

function hasPaymentHistory(user) {
  return Boolean(
    (user.subscription && user.subscription.customer) ||
    (user.paypal && user.paypal.id) ||
    (user.paypalPrevious && user.paypalPrevious.length)
  );
}

async function listAll(list) {
  let all = [];
  let startingAfter;

  for (let i = 0; i < MAX_STRIPE_PAGES; i++) {
    const params = { limit: 100 };
    if (startingAfter) params.starting_after = startingAfter;

    const page = await list(params);
    const data = page.data || [];
    all = all.concat(data);

    if (!page.has_more || !data.length) break;
    startingAfter = data[data.length - 1].id;
  }

  return all;
}

// What each payment was for, in words, never Stripe's ids or invoice
// numbers (the PDF carries those): "Subscription started", "December
// renewal" ("2027 renewal" on a yearly plan), "Added site, rest of
// December", otherwise "Payment"
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

// Longer than any month: a yearly plan's period
const YEARLY_SECONDS = 40 * 24 * 60 * 60;

function isYearly(period) {
  return period.end - period.start > YEARLY_SECONDS;
}

// A period's month, from its start, or on a yearly plan the year most of
// it falls in: a year from 3 December 2026 is 2027's
function periodName(period) {
  if (isYearly(period)) {
    const middle = new Date(((period.start + period.end) / 2) * 1000);
    return String(middle.getUTCFullYear());
  }
  return MONTHS[new Date(period.start * 1000).getUTCMonth()];
}

// Whether a line is a proration, in the pinned API's shape (under its
// parent's details) or an older one's
function isProration(line) {
  const parent = line.parent || {};
  const details =
    parent.subscription_item_details || parent.invoice_item_details;
  return Boolean((details && details.proration) || line.proration);
}

function hasPeriod(line) {
  return Boolean(line.period && line.period.end > line.period.start);
}

// interval is the subscription's plan's ("month" or "year"), when known
function describeInvoice(invoice, interval) {
  const lines = (invoice.lines && invoice.lines.data) || [];
  // The plan for a whole period: what a renewal, or a switch between
  // monthly and yearly, which starts a new period, pays for
  const plan = lines.find(
    (line) => line.amount > 0 && hasPeriod(line) && !isProration(line)
  );
  // The rest of the period for sites added during it (proration_behavior
  // "always_invoice" in dashboard/account/util/cardPayment.js)
  const added = lines.find(
    (line) => line.amount > 0 && hasPeriod(line) && isProration(line)
  );

  switch (invoice.billing_reason) {
    case "subscription_create":
      return "Subscription started";
    case "subscription_cycle":
      return plan ? periodName(plan.period) + " renewal" : "Renewal";
    case "subscription_update":
      if (plan) return periodName(plan.period) + " renewal";
      if (added)
        return (
          "Added site, rest of " +
          // From the plan: a site added near the end of a year has a
          // proration as short as a month
          ((interval ? interval === "year" : isYearly(added.period))
            ? "the year"
            : MONTHS[new Date(added.period.start * 1000).getUTCMonth()])
        );
      return "Payment";
    default:
      return "Payment";
  }
}

// Amounts in this table always show the currency's minor digits: "$6.00"
function money(amount, currency) {
  return formatMoney.fromMinor(amount, currency, { fixed: true });
}

// "Refunded", "$2.00 refunded", or nothing for a charge kept in full
function describeRefund(charge) {
  if (!charge || !charge.amount_refunded) return null;
  if (charge.refunded) return "Refunded";
  return money(charge.amount_refunded, charge.currency) + " refunded";
}

const OVERDUE = ["past_due", "unpaid"];

// Under the pinned API version (helper/stripe) neither an invoice nor a
// charge names the other. An invoice lists its payments (expanded below),
// each a payment intent or, for old invoices, a charge
function invoicePayments(invoice) {
  return ((invoice.payments && invoice.payments.data) || [])
    .map((invoicePayment) => invoicePayment.payment || {})
    .filter((payment) => payment.payment_intent || payment.charge);
}

// The charge behind a paid invoice, to read its refunds from
function chargeFor(invoice, charges) {
  for (const payment of invoicePayments(invoice)) {
    const charge = payment.charge
      ? charges.byId.get(idOf(payment.charge))
      : charges.byIntent.get(idOf(payment.payment_intent));
    if (charge && (charge.status === "succeeded" || charge.paid)) return charge;
  }
  return null;
}

// An expandable field is an id or the object itself
function idOf(field) {
  return field && typeof field === "object" ? field.id : field;
}

function subscriptionOf(invoice) {
  const details = invoice.parent && invoice.parent.subscription_details;
  return (details && idOf(details.subscription)) || null;
}

function intervalOf(subscription) {
  try {
    const plan = subscription && plans.fromSubscription(subscription);
    return (plan && plan.interval) || null;
  } catch (err) {
    return null;
  }
}

function stripeInvoice(invoice, charges, subscription) {
  let status;
  let payNow = false;

  // Read status, not invoice.paid, which a later API version removes
  if (invoice.status === "paid") {
    // What was charged, not the total: account credit can pay part or all
    // of an invoice. One that took no money, such as a free first period or
    // one paid from credit, is not a payment
    if (!invoice.amount_paid) return null;
    const charge = chargeFor(invoice, charges);
    status = describeRefund(charge) || "Paid";
  } else if (invoice.status === "open") {
    // Only what the current subscription still owes. Drafts, voided and
    // uncollectible invoices, and open ones from an old subscription, are
    // left out (#3096, for the maintainer to confirm)
    if (!subscription.id || subscriptionOf(invoice) !== subscription.id)
      return null;
    status = "Unpaid";
    payNow = OVERDUE.includes(subscription.status);
  } else {
    return null;
  }

  return {
    id: invoice.id,
    created: invoice.created * 1000,
    description: describeInvoice(invoice, intervalOf(subscription)),
    amount: money(
      status === "Unpaid" ? invoice.amount_remaining : invoice.amount_paid,
      invoice.currency
    ),
    status,
    problem: status === "Unpaid",
    payNow,
    pdf: invoice.invoice_pdf || null,
  };
}

// Charges made with charges.create, for extra sites, have no invoice: those
// that no invoice's payments point to. Only those that took money are listed.
function stripeCharge(charge, invoiced) {
  if (invoiced.has(charge.id)) return null;
  if (charge.payment_intent && invoiced.has(idOf(charge.payment_intent)))
    return null;

  let status;
  if (charge.status === "succeeded" || (!charge.status && charge.paid))
    status = describeRefund(charge) || "Paid";
  else if (charge.status === "pending") status = "Pending";
  else return null;

  return {
    id: charge.id,
    created: charge.created * 1000,
    // Extra sites were charged without an invoice before invoices were
    // used for them; any other charge's description may be Stripe's
    // ("Invoice 1A2B3C4D-0002"), so it isn't shown
    description:
      charge.description === "Charge for the remaining billing period"
        ? "Extra site"
        : "Payment",
    amount: money(charge.amount, charge.currency),
    status,
    pdf: null,
  };
}

async function loadStripe(subscription) {
  const stripe = getClient();
  if (!stripe) throw new Error("Stripe is not configured");

  const customer = subscription.customer;
  const [invoices, charges] = await Promise.all([
    listAll((params) =>
      stripe.invoices.list({
        ...params,
        customer,
        expand: ["data.payments"],
      })
    ),
    listAll((params) => stripe.charges.list({ ...params, customer })),
  ]);

  const byId = new Map(charges.map((charge) => [charge.id, charge]));
  const byIntent = new Map();
  charges.forEach((charge) => {
    const intent = idOf(charge.payment_intent);
    // A payment intent retried after a decline has several charges: the
    // one that succeeded is the one refunds are made against
    if (intent && (!byIntent.has(intent) || charge.status === "succeeded"))
      byIntent.set(intent, charge);
  });

  // Every payment intent and charge an invoice was paid with
  const invoiced = new Set();
  invoices.forEach((invoice) =>
    invoicePayments(invoice).forEach((payment) => {
      if (payment.payment_intent) invoiced.add(idOf(payment.payment_intent));
      if (payment.charge) invoiced.add(idOf(payment.charge));
    })
  );

  return invoices
    .map((invoice) => stripeInvoice(invoice, { byId, byIntent }, subscription))
    .concat(charges.map((charge) => stripeCharge(charge, invoiced)))
    .filter(Boolean);
}

// Declined and failed transactions took no money, so they aren't listed.
// PayPal's transaction doesn't say how much of a partial refund went back.
const PAYPAL_STATUSES = {
  COMPLETED: "Paid",
  REFUNDED: "Refunded",
  PARTIALLY_REFUNDED: "Partly refunded",
  PENDING: "Pending",
};

function paypalTransaction(transaction) {
  const gross =
    transaction.amount_with_breakdown &&
    transaction.amount_with_breakdown.gross_amount;
  const status = PAYPAL_STATUSES[transaction.status];
  const time = Date.parse(transaction.time);

  if (!gross || !status || isNaN(time)) return null;

  const amount = Number(gross.value);
  if (!isFinite(amount)) return null;

  return {
    id: transaction.id,
    created: time,
    description: "PayPal payment",
    amount: formatMoney(Math.abs(amount), gross.currency_code, {
      fixed: true,
    }),
    status,
    pdf: null,
  };
}

// One subscription's transactions, from start (a time in ms)
async function loadPayPalSubscription(id, start) {
  const now = Date.now();

  const url =
    `${config.paypal.api_base}/v1/billing/subscriptions/` +
    `${encodeURIComponent(id)}/transactions` +
    `?start_time=${encodeURIComponent(new Date(start).toISOString())}` +
    `&end_time=${encodeURIComponent(new Date(now).toISOString())}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PAYPAL_TIMEOUT);
  let json;

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        Authorization: `Basic ${Buffer.from(
          `${config.paypal.client_id}:${config.paypal.secret}`
        ).toString("base64")}`,
      },
    });
    if (!response.ok)
      throw new Error(`PayPal returned HTTP ${response.status}`);
    json = await response.json();
  } finally {
    clearTimeout(timer);
  }

  return ((json && json.transactions) || [])
    .map(paypalTransaction)
    .filter(Boolean);
}

// The current subscription's transactions and those of the subscriptions a
// restart replaced (user.paypalPrevious, a few at most), each listed once
async function loadPayPal(user) {
  const now = Date.now();
  const created = Date.parse(user.paypal.create_time || user.paypal.start_time);
  // A minute early, in case the clocks disagree
  const start = isNaN(created) ? now - PAYPAL_FALLBACK_RANGE : created - 60000;
  // A replaced subscription's own dates aren't kept: look back to when the
  // account was made
  const accountStart =
    typeof user.created === "number" && user.created > 0
      ? user.created - 60000
      : now - PAYPAL_FALLBACK_RANGE;

  const requests = [];
  const seen = new Set();

  if (user.paypal.id) {
    seen.add(user.paypal.id);
    requests.push(loadPayPalSubscription(user.paypal.id, start));
  }

  (user.paypalPrevious || []).slice(-MAX_PAYPAL_PREVIOUS).forEach((id) => {
    if (typeof id !== "string" || !id || seen.has(id)) return;
    seen.add(id);
    requests.push(loadPayPalSubscription(id, Math.min(accountStart, start)));
  });

  const ids = new Set();
  return (await Promise.all(requests)).flat().filter((payment) => {
    if (ids.has(payment.id)) return false;
    ids.add(payment.id);
    return true;
  });
}

// Resolves to { payments, failed }: payments newest first, failed true when
// Stripe or PayPal couldn't be reached (the other's payments still show).
// A partial list isn't cached, so the next view asks again.
async function paymentHistory(user) {
  const key = cacheKey(user);
  if (cache.has(key)) return cache.get(key);

  const subscription = user.subscription || {};
  const hasPayPal = Boolean(
    (user.paypal && user.paypal.id) ||
    (user.paypalPrevious && user.paypalPrevious.length)
  );

  const results = await Promise.allSettled([
    subscription.customer ? loadStripe(subscription) : [],
    hasPayPal ? loadPayPal({ ...user, paypal: user.paypal || {} }) : [],
  ]);

  let payments = [];
  let failed = false;

  results.forEach((result, i) => {
    if (result.status === "fulfilled") {
      payments = payments.concat(result.value);
    } else {
      failed = true;
      console.error(
        "Payments:",
        user.uid,
        i === 0 ? "Stripe" : "PayPal",
        result.reason && result.reason.message
      );
    }
  });

  payments.sort((a, b) => b.created - a.created);
  payments.forEach((payment) => {
    payment.date = shortDate.format(payment.created);
    payment.isoDate = new Date(payment.created).toISOString().slice(0, 10);
  });

  const history = { payments, failed };
  if (!failed) cache.set(key, history);
  return history;
}

paymentHistory.hasPaymentHistory = hasPaymentHistory;
paymentHistory._cache = cache;

module.exports = paymentHistory;
