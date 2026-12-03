// A customer's past payments, newest first, for the Payments page: Stripe
// invoices, Stripe charges made without an invoice (extra sites added before
// invoices were used for them) and PayPal subscription transactions.
//
// Each payment links its Stripe invoice PDF when there is one. Never link
// hosted_invoice_url: Blot owns the checkout (#3096).

const config = require("config");
const { LRUCache } = require("lru-cache");
const formatMoney = require("helper/formatMoney");

// "Dec 3, 2026", short enough for the table's first column on a phone
const shortDate = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});
const { getClient } = require("models/user/syncPaymentMethods");

// Enough for decades of monthly renewals; stops a runaway loop
const MAX_STRIPE_PAGES = 10;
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
    paypal.status,
    lastPayPalPayment,
  ].join(":");
}

function hasPaymentHistory(user) {
  return Boolean(
    (user.subscription && user.subscription.customer) ||
    (user.paypal && user.paypal.id)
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

const INVOICE_DESCRIPTIONS = {
  subscription_create: "Subscription started",
  subscription_cycle: "Renewal",
  subscription_update: "Subscription change",
  subscription_threshold: "Subscription",
  manual: "Payment",
};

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

function stripeInvoice(invoice, chargesById, subscription) {
  let status;
  let payNow = false;

  // Read status, not invoice.paid, which a later API version removes
  if (invoice.status === "paid") {
    // What was charged, not the total: account credit can pay part or all
    // of an invoice. One that took no money, such as a free first period or
    // one paid from credit, is not a payment
    if (!invoice.amount_paid) return null;
    const charge = invoice.charge && chargesById.get(invoice.charge);
    status = describeRefund(charge) || "Paid";
  } else if (invoice.status === "open") {
    // Only what the current subscription still owes. Drafts, voided and
    // uncollectible invoices, and open ones from an old subscription, are
    // left out (#3096, for the maintainer to confirm)
    if (!subscription.id || invoice.subscription !== subscription.id)
      return null;
    status = "Unpaid";
    payNow = OVERDUE.includes(subscription.status);
  } else {
    return null;
  }

  return {
    id: invoice.id,
    created: invoice.created * 1000,
    description:
      INVOICE_DESCRIPTIONS[invoice.billing_reason] ||
      invoice.description ||
      "Payment",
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

// Charges made with charges.create, for extra sites, have no invoice. Only
// those that took money are listed.
function stripeCharge(charge) {
  if (charge.invoice) return null;

  let status;
  if (charge.status === "succeeded" || (!charge.status && charge.paid))
    status = describeRefund(charge) || "Paid";
  else if (charge.status === "pending") status = "Pending";
  else return null;

  return {
    id: charge.id,
    created: charge.created * 1000,
    description:
      charge.description === "Charge for the remaining billing period"
        ? "Extra site"
        : charge.description || "Payment",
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
    listAll((params) => stripe.invoices.list({ ...params, customer })),
    listAll((params) => stripe.charges.list({ ...params, customer })),
  ]);

  const chargesById = new Map(charges.map((charge) => [charge.id, charge]));

  return invoices
    .map((invoice) => stripeInvoice(invoice, chargesById, subscription))
    .concat(charges.map(stripeCharge))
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

async function loadPayPal(paypal) {
  const now = Date.now();
  const created = Date.parse(paypal.create_time || paypal.start_time);
  // A minute early, in case the clocks disagree
  const start = isNaN(created) ? now - PAYPAL_FALLBACK_RANGE : created - 60000;

  const url =
    `${config.paypal.api_base}/v1/billing/subscriptions/` +
    `${encodeURIComponent(paypal.id)}/transactions` +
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

// Resolves to { payments, failed }: payments newest first, failed true when
// Stripe or PayPal couldn't be reached (the other's payments still show).
// A partial list isn't cached, so the next view asks again.
async function paymentHistory(user) {
  const key = cacheKey(user);
  if (cache.has(key)) return cache.get(key);

  const subscription = user.subscription || {};
  const paypal = user.paypal && user.paypal.id ? user.paypal : null;

  const results = await Promise.allSettled([
    subscription.customer ? loadStripe(subscription) : [],
    paypal ? loadPayPal(paypal) : [],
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
