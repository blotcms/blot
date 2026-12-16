// Blot's prices, from the price list in config/billing/prices.js: what a
// Stripe plan or price, or a PayPal plan, charges and how often, and its
// counterpart on the other interval. Nothing here calls Stripe or PayPal.
//
// A plan is { interval, currency, amount, intervalMs, offered, legacy,
// stripe: { plan, lookup_key }, paypal: [ids] } with amount in the currency's
// minor units ($6 is 600).
const config = require("../../config");
const prices = require("../../../config/billing/prices");

const DAY_MS = 24 * 60 * 60 * 1000;
const INTERVAL_MS = { month: 30 * DAY_MS, year: 365 * DAY_MS };

const prettyPrice = require("../../helper/prettyPrice");

// How many minor units a currency has: 0 for yen, 2 for the rest
const decimals = prettyPrice.decimals;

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
    // A copy of the Price with its currency_options is the Price itself:
    // it wins if the list has moved on since
    const option = object.currency_options && object.currency_options[currency];
    if (
      byKey &&
      (!option ||
        typeof option.unit_amount !== "number" ||
        option.unit_amount === byKey.amount)
    )
      return byKey;
  }

  if (!object) return null;

  const interval =
    object.interval || (object.recurring && object.recurring.interval);

  if (!INTERVAL_MS[interval]) return null;

  // On a multi-currency Price the charged amount is in currency_options.
  // Its own amount (unit_amount, or a Plan's amount) is in its own currency,
  // USD for Blot's Prices, so it only counts when that is the currency
  // charged: otherwise the amount is unknown, never the USD one.
  const option = object.currency_options && object.currency_options[currency];
  const ownCurrency = String(object.currency || currency).toLowerCase();
  let amount;

  if (option && typeof option.unit_amount === "number")
    amount = option.unit_amount;
  else if (ownCurrency === currency)
    amount =
      typeof object.amount === "number" ? object.amount : object.unit_amount;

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

// "$6" for USD, "€6" for EUR (helper/prettyPrice, which takes the options)
function format(amount, currency, options) {
  return prettyPrice(amount, currency, options);
}

// The plan a Stripe subscription pays, priced in the currency it charges.
// Read from the subscription's item (or its plan, as stored before #3096's
// step 3) and the subscription's currency, never from the Price's own
// amount alone: on a multi-currency Price that is the USD amount. Takes a
// subscription as Stripe returns it or as it is stored on the user. Null
// when the price can't be told.
function fromSubscription(subscription) {
  if (!subscription || typeof subscription !== "object") return null;

  const item =
    subscription.items &&
    Array.isArray(subscription.items.data) &&
    subscription.items.data[0];

  const price = (item && (item.price || item.plan)) || subscription.plan;

  if (!price) return null;

  const currency =
    subscription.currency || (typeof price === "object" && price.currency);

  return fromStripe(price, currency);
}

// The currencies offered to new customers, USD first, as lowercase codes
function offeredCurrencies() {
  return Object.keys(prices.CURRENCIES).filter(
    (currency) => currency === "usd" || prices.CURRENCIES[currency].offered
  );
}

function isOffered(currency) {
  return offeredCurrencies().includes(String(currency || "").toLowerCase());
}

module.exports = {
  all,
  fromPaypal,
  fromStripe,
  fromSubscription,
  counterpart,
  current,
  paypalPlanIdsForSignUp,
  paypalEnvironment,
  offeredCurrencies,
  isOffered,
  decimals,
  format,
  INTERVAL_MS,
};
