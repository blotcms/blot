// What Stripe and PayPal should hold, from the price list
// (config/billing/prices.js), and what to create to get there. Pure
// functions: the scripts beside this fetch what exists and run the actions.
const prices = require("../../../config/billing/prices");

const INTERVALS = ["month", "year"];

// Currencies with no minor unit, as Stripe and PayPal count them
const ZERO_DECIMAL = ["jpy"];

function decimals(currency) {
  return ZERO_DECIMAL.includes(String(currency).toLowerCase()) ? 0 : 2;
}

// 500 GBP minor units -> "5.00", 1100 JPY -> "1100"
function toPaypalValue(amount, currency) {
  const places = decimals(currency);
  return (amount / Math.pow(10, places)).toFixed(places);
}

// "5.00" GBP -> 500
function fromPaypalValue(value, currency) {
  return Math.round(parseFloat(value) * Math.pow(10, decimals(currency)));
}

function amountFor(entry, interval) {
  return interval === "month" ? entry.monthly : entry.monthly * 12;
}

// One Stripe Price per interval: USD, with every other currency in its
// currency_options
function stripeDesired(list = prices) {
  const usd = list.CURRENCIES.usd;

  return {
    product: list.STRIPE_PRODUCT,
    prices: INTERVALS.map((interval) => {
      const currency_options = {};

      for (const [currency, entry] of Object.entries(list.CURRENCIES)) {
        if (currency === "usd") continue;
        currency_options[currency] = {
          unit_amount: amountFor(entry, interval),
        };
      }

      return {
        lookup_key: list.LOOKUP_KEYS[interval],
        interval,
        currency: "usd",
        unit_amount: amountFor(usd, interval),
        currency_options,
      };
    }),
  };
}

// The currencies and amounts a Price charges, other than its own currency,
// as { gbp: 500 }. Stripe includes the Price's own currency in
// currency_options when it is expanded.
function optionAmounts(price) {
  const amounts = {};
  for (const [currency, option] of Object.entries(
    price.currency_options || {}
  )) {
    if (currency === price.currency) continue;
    amounts[currency] = option && option.unit_amount;
  }
  return amounts;
}

// Why an existing Price doesn't match what the list asks for, or null
function stripeMismatch(want, price, productId) {
  const reasons = [];
  const productOf =
    price.product && typeof price.product === "object"
      ? price.product.id
      : price.product;

  if (!price.active) reasons.push("inactive");
  if (productOf !== productId) reasons.push("on product " + productOf);
  if (price.currency !== want.currency)
    reasons.push("currency " + price.currency);
  if (price.unit_amount !== want.unit_amount)
    reasons.push(want.currency + " " + price.unit_amount);

  const recurring = price.recurring || {};
  if (recurring.interval !== want.interval || recurring.interval_count !== 1)
    reasons.push(
      "every " + recurring.interval_count + " " + recurring.interval
    );

  const have = optionAmounts(price);
  const currencies = new Set(
    Object.keys(have).concat(Object.keys(want.currency_options))
  );

  for (const currency of currencies) {
    const wanted =
      want.currency_options[currency] &&
      want.currency_options[currency].unit_amount;
    if (have[currency] !== wanted)
      reasons.push(
        currency +
          " " +
          (have[currency] === undefined ? "missing" : have[currency]) +
          (wanted === undefined ? " (not in the list)" : ", want " + wanted)
      );
  }

  return reasons.length ? reasons.join(", ") : null;
}

function stripePriceParams(want, productId) {
  return {
    product: productId,
    currency: want.currency,
    unit_amount: want.unit_amount,
    recurring: { interval: want.interval, interval_count: 1 },
    lookup_key: want.lookup_key,
    nickname: "Blot " + want.interval + "ly",
    currency_options: want.currency_options,
  };
}

// existing: { product: Product or null, prices: { [lookup_key]: Price or
// null } }, with each Price's currency_options expanded.
// Returns { actions, ok }. Each action is
//   { type: "create_product", params }
//   { type: "create_price", lookup_key, params, replaces, reason }
// A Price is never changed: one that no longer matches is replaced by a new
// Price that takes its lookup_key (transfer_lookup_key), and the old one
// keeps charging its subscribers.
function planStripe(desired, existing) {
  const actions = [];
  const ok = [];
  const productId = desired.product.id;

  if (!existing.product) {
    actions.push({
      type: "create_product",
      params: { id: productId, name: desired.product.name },
    });
  } else if (!existing.product.active) {
    // Stripe won't create a Price on an archived Product: unarchive it in
    // the Dashboard rather than have a script decide
    throw new Error(
      "Stripe product " + productId + " is archived: unarchive it first"
    );
  }

  for (const want of desired.prices) {
    const price = existing.prices[want.lookup_key];
    const params = stripePriceParams(want, productId);

    if (!price) {
      actions.push({
        type: "create_price",
        lookup_key: want.lookup_key,
        params,
        replaces: null,
        reason: "missing",
      });
      continue;
    }

    const reason = stripeMismatch(want, price, productId);

    if (!reason) {
      ok.push({ lookup_key: want.lookup_key, id: price.id });
      continue;
    }

    actions.push({
      type: "create_price",
      lookup_key: want.lookup_key,
      params: Object.assign(params, { transfer_lookup_key: true }),
      replaces: price.id,
      reason,
    });
  }

  return { actions, ok };
}

// One PayPal plan per currency and interval, with the id the list records
// for this environment ("sandbox" or "live") and the environment variable
// that held it before the list, if any
function paypalDesired(environment, list = prices, env = process.env) {
  const wanted = [];

  for (const [currency, entry] of Object.entries(list.CURRENCIES)) {
    // PayPal can't take this currency (config/billing/prices.js)
    if (entry.paypal === false) continue;

    for (const interval of INTERVALS) {
      const envName = entry.paypalEnv && entry.paypalEnv[interval];
      const recorded =
        entry.paypal && entry.paypal[interval]
          ? entry.paypal[interval][environment]
          : null;

      wanted.push({
        currency,
        interval,
        amount: amountFor(entry, interval),
        envName: envName || null,
        ids: [envName && env[envName], recorded]
          .filter(Boolean)
          .filter((id, i, ids) => ids.indexOf(id) === i),
        recorded: recorded || null,
      });
    }
  }

  return wanted;
}

// The regular billing cycle of a PayPal plan, as { currency, interval,
// amount }, or null for a plan shaped differently from Blot's (a trial, a
// tiered price, a cycle of several months)
function paypalTerms(plan) {
  const cycles = (plan.billing_cycles || []).filter(
    (cycle) => cycle.tenure_type === "REGULAR"
  );

  if (cycles.length !== 1 || (plan.billing_cycles || []).length !== 1)
    return null;

  const cycle = cycles[0];
  const frequency = cycle.frequency || {};
  const price =
    cycle.pricing_scheme && cycle.pricing_scheme.fixed_price
      ? cycle.pricing_scheme.fixed_price
      : null;

  if (!price || frequency.interval_count !== 1) return null;

  const interval = { MONTH: "month", YEAR: "year" }[frequency.interval_unit];
  if (!interval) return null;

  const currency = String(price.currency_code).toLowerCase();

  return {
    currency,
    interval,
    amount: fromPaypalValue(price.value, currency),
  };
}

function paypalMismatch(want, plan) {
  const reasons = [];
  if (plan.status !== "ACTIVE") reasons.push(String(plan.status).toLowerCase());
  if (!plan.quantity_supported) reasons.push("no quantity");

  const terms = paypalTerms(plan);
  if (!terms) {
    reasons.push("not a plain " + want.interval + "ly plan");
  } else {
    if (terms.currency !== want.currency) reasons.push(terms.currency);
    if (terms.interval !== want.interval) reasons.push(terms.interval + "ly");
    if (terms.amount !== want.amount)
      reasons.push(terms.amount + ", want " + want.amount);
  }

  return reasons.length ? reasons.join(", ") : null;
}

function paypalPlanBody(want, productId) {
  const label = want.currency.toUpperCase();
  return {
    product_id: productId,
    name: "Blot " + want.interval + "ly (" + label + ")",
    description:
      "A " + want.interval + "ly subscription to Blot, per site, in " + label,
    status: "ACTIVE",
    quantity_supported: true,
    billing_cycles: [
      {
        frequency: {
          interval_unit: want.interval.toUpperCase(),
          interval_count: 1,
        },
        tenure_type: "REGULAR",
        sequence: 1,
        total_cycles: 0,
        pricing_scheme: {
          fixed_price: {
            value: toPaypalValue(want.amount, want.currency),
            currency_code: label,
          },
        },
      },
    ],
    payment_preferences: {
      auto_bill_outstanding: true,
      payment_failure_threshold: 3,
    },
  };
}

// desired: from paypalDesired. existing: { product: catalog product or null,
// plans: [plan details] } (PayPal's plans, with billing_cycles).
// Returns { actions, ok, found, problems }:
//   ok        the recorded plan exists and matches
//   found     no id is recorded, but a matching active plan exists: paste it
//   problems  a recorded plan is missing or no longer matches. Nothing is
//             changed: PayPal's update-pricing-schemes reaches subscribers.
//   actions   { type: "create_product", body } and
//             { type: "create_plan", want, body } for the rest
function planPaypal(desired, existing, product = prices.PAYPAL_PRODUCT) {
  const actions = [];
  const ok = [];
  const found = [];
  const problems = [];
  const byId = new Map(existing.plans.map((plan) => [plan.id, plan]));

  for (const want of desired) {
    if (want.ids.length) {
      for (const id of want.ids) {
        const plan = byId.get(id);
        const reason = plan ? paypalMismatch(want, plan) : "not found";
        if (reason) problems.push({ want, id, reason });
        else ok.push({ want, id });
      }
      continue;
    }

    // Prefer a plan on Blot's own product, then the oldest
    const match = existing.plans
      .filter((plan) => !paypalMismatch(want, plan))
      .sort(
        (a, b) =>
          (b.product_id === product.id) - (a.product_id === product.id) ||
          String(a.create_time).localeCompare(String(b.create_time))
      )[0];

    if (match) {
      found.push({ want, id: match.id });
      continue;
    }

    actions.push({
      type: "create_plan",
      want,
      body: paypalPlanBody(want, product.id),
    });
  }

  if (!existing.product && actions.length) {
    const { id, name, type, category } = product;
    actions.unshift({
      type: "create_product",
      body: { id, name, type, category },
    });
  }

  return { actions, ok, found, problems };
}

// Subscriptions grouped by the Price or Plan they pay: [{ price, lookup_key,
// currency, interval, amount, subscriptions, sites, statuses }], most
// subscriptions first. Ended subscriptions are left out.
function countStripe(subscriptions) {
  const ENDED = ["canceled", "incomplete_expired"];
  const groups = new Map();

  for (const subscription of subscriptions) {
    if (ENDED.includes(subscription.status)) continue;

    const items = (subscription.items && subscription.items.data) || [];

    for (const item of items) {
      const price = item.price || item.plan || {};
      const currency = subscription.currency || price.currency;
      const key = price.id + " " + currency;
      const option = price.currency_options && price.currency_options[currency];

      if (!groups.has(key))
        groups.set(key, {
          price: price.id,
          lookup_key: price.lookup_key || null,
          currency,
          interval:
            (price.recurring && price.recurring.interval) || price.interval,
          amount:
            option && typeof option.unit_amount === "number"
              ? option.unit_amount
              : typeof price.unit_amount === "number"
                ? price.unit_amount
                : price.amount,
          subscriptions: 0,
          sites: 0,
          statuses: {},
        });

      const group = groups.get(key);
      group.subscriptions++;
      group.sites += item.quantity || 0;
      group.statuses[subscription.status] =
        (group.statuses[subscription.status] || 0) + 1;
    }
  }

  return Array.from(groups.values()).sort(
    (a, b) => b.subscriptions - a.subscriptions
  );
}

module.exports = {
  decimals,
  toPaypalValue,
  fromPaypalValue,
  stripeDesired,
  stripeMismatch,
  planStripe,
  paypalDesired,
  paypalTerms,
  paypalMismatch,
  paypalPlanBody,
  planPaypal,
  countStripe,
};
