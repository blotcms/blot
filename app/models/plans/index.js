// Blot's prices, from the price list in config/billing/prices.js: what a
// Stripe plan or price, or a PayPal plan, charges and how often, and its
// counterpart on the other interval. Nothing here calls Stripe or PayPal.
//
// A plan is { interval, currency, amount, intervalMs, offered, legacy,
// stripe: { plan, lookup_key }, paypal: [ids] } with amount in the currency's
// minor units ($6 is 600).
const config = require("config");
const prices = require("../../../config/billing/prices");

const DAY_MS = 24 * 60 * 60 * 1000;
const INTERVAL_MS = { month: 30 * DAY_MS, year: 365 * DAY_MS };

// Currencies with no minor unit, as Stripe and PayPal count them, among the
// ones the price list uses
const ZERO_DECIMAL = ["jpy"];

function decimals(currency) {
  return ZERO_DECIMAL.includes(String(currency).toLowerCase()) ? 0 : 2;
}

// "sandbox" or "live", whichever PayPal API this process talks to
function paypalEnvironment() {
  return String((config.paypal && config.paypal.api_base) || "").includes(
    "sandbox"
  )
    ? "sandbox"
    : "live";
}

// The PayPal plan ids for one interval of a currency in the price list: the
// environment variable first, as before the price list, then the id
// recorded for this environment
function paypalIds(envName, recorded) {
  const environment = paypalEnvironment();
  return [envName && process.env[envName], recorded && recorded[environment]]
    .filter(Boolean)
    .filter((id, i, ids) => ids.indexOf(id) === i);
}

function build() {
  const list = [];

  for (const [currency, entry] of Object.entries(prices.CURRENCIES)) {
    for (const interval of ["month", "year"]) {
      list.push({
        interval,
        intervalMs: INTERVAL_MS[interval],
        currency,
        amount: interval === "month" ? entry.monthly : entry.monthly * 12,
        offered: Boolean(entry.offered),
        legacy: false,
        stripe: {
          plan: (entry.stripe && entry.stripe[interval]) || null,
          lookup_key: prices.LOOKUP_KEYS[interval],
        },
        paypal: paypalIds(
          entry.paypalEnv && entry.paypalEnv[interval],
          entry.paypal && entry.paypal[interval]
        ),
      });
    }
  }

  for (const entry of prices.LEGACY) {
    list.push({
      interval: entry.interval,
      intervalMs: INTERVAL_MS[entry.interval],
      currency: "usd",
      amount: entry.amount,
      offered: false,
      legacy: true,
      stripe: { plan: entry.stripe || null, lookup_key: null },
      paypal: paypalIds(entry.paypalEnv, null),
    });
  }

  return list;
}

// Built on each call: the PayPal ids depend on the environment, which specs
// change
function all() {
  return build();
}

// The plan a PayPal plan id belongs to, or null when it isn't one of ours
function fromPaypal(planID) {
  if (!planID) return null;
  return all().find((plan) => plan.paypal.includes(planID)) || null;
}

// The plan a Stripe plan or price belongs to. Takes an id or the plan or
// price object Stripe returns (on a subscription, `plan` or an item's
// `price`). A legacy Plan is found by its id (monthly_6), a Price by its
// lookup_key and currency. A Price whose lookup_key has moved on to a newer
// one is still described from its own interval and amount, so an older price
// keeps working. Null when nothing is known about it.
function fromStripe(planOrId, currency) {
  if (!planOrId) return null;

  const object = typeof planOrId === "object" ? planOrId : null;
  const id = object ? object.id : planOrId;
  currency = String(currency || (object && object.currency) || "usd");
  currency = currency.toLowerCase();

  const list = all();

  const byPlan = list.find(
    (plan) => plan.stripe.plan && plan.stripe.plan === id
  );
  if (byPlan) return byPlan;

  if (object && object.lookup_key) {
    const byKey = list.find(
      (plan) =>
        !plan.legacy &&
        plan.stripe.lookup_key === object.lookup_key &&
        plan.currency === currency
    );
    if (byKey) return byKey;
  }

  if (!object) return null;

  const interval =
    object.interval || (object.recurring && object.recurring.interval);

  if (!INTERVAL_MS[interval]) return null;

  // On a multi-currency Price the charged amount is in currency_options
  const option = object.currency_options && object.currency_options[currency];
  const amount =
    option && typeof option.unit_amount === "number"
      ? option.unit_amount
      : typeof object.amount === "number"
        ? object.amount
        : object.unit_amount;

  if (typeof amount !== "number") return null;

  return {
    interval,
    intervalMs: INTERVAL_MS[interval],
    currency,
    amount,
    offered: false,
    legacy: true,
    stripe: { plan: id || null, lookup_key: object.lookup_key || null },
    paypal: [],
  };
}

// The same price on the other interval: monthly_6 for yearly_72 and back
// again. Legacy plans pair with the legacy plan of the same rate, which is
// twelve months for $2, $3 and $6 and eleven for $4 and $5. Null when there
// is none.
function counterpart(plan) {
  if (!plan) return null;

  const other = plan.interval === "month" ? "year" : "month";
  const list = all();

  if (plan.legacy) {
    const index = prices.LEGACY.findIndex(
      (entry) => entry.stripe && entry.stripe === plan.stripe.plan
    );
    if (index === -1) return null;
    const partner = prices.LEGACY[index % 2 === 0 ? index + 1 : index - 1];
    return (
      list.find(
        (candidate) =>
          candidate.legacy &&
          candidate.interval === other &&
          candidate.stripe.plan === (partner && partner.stripe)
      ) || null
    );
  }

  return (
    list.find(
      (candidate) =>
        !candidate.legacy &&
        candidate.currency === plan.currency &&
        candidate.interval === other
    ) || null
  );
}

// The plan new customers sign up to in a currency (USD unless given)
function current(interval, currency) {
  currency = String(currency || "usd").toLowerCase();
  return (
    all().find(
      (plan) =>
        !plan.legacy && plan.currency === currency && plan.interval === interval
    ) || null
  );
}

// The PayPal plan ids a new subscription may start on: every plan of every
// offered currency, and the legacy plans, which were accepted before
function paypalPlanIdsForSignUp() {
  return all()
    .filter((plan) => plan.offered || plan.legacy)
    .reduce((ids, plan) => ids.concat(plan.paypal), []);
}

// "$6" for USD exactly as helper/prettyPrice shows it, and the currency's own
// format otherwise
function format(amount, currency) {
  currency = String(currency || "usd").toLowerCase();
  const units = amount / Math.pow(10, decimals(currency));

  if (currency === "usd") return require("helper/prettyPrice")(amount);

  return new Intl.NumberFormat("en", {
    style: "currency",
    currency: currency.toUpperCase(),
    minimumFractionDigits: Number.isInteger(units) ? 0 : decimals(currency),
  }).format(units);
}

module.exports = {
  all,
  fromPaypal,
  fromStripe,
  counterpart,
  current,
  paypalPlanIdsForSignUp,
  paypalEnvironment,
  decimals,
  format,
  INTERVAL_MS,
};
