// Every price Blot charges, in one place. app/models/plans reads it, and the
// scripts in scripts/billing make Stripe and PayPal match it (stripe.js and
// paypal.js; how to run them is at the top of each). Change a price here,
// then run those scripts. scripts/billing/subscribers.js counts who pays
// what.
//
// Amounts are in the currency's minor units, as Stripe and PayPal count them:
// $6 is 600, and yen has no minor unit, so ¥1,100 is 1100. A yearly price is
// twelve monthly ones.
//
// Stripe: one Product (STRIPE_PRODUCT) and one Price per interval, found by
// its lookup_key, never by id, so the same file serves the sandbox and live.
// Each Price is in USD, with every other currency in its currency_options.
// Prices are immutable: when an amount here changes, the script creates a new
// Price and moves the lookup_key to it, and existing subscribers stay on the
// old one.
//
// PayPal has no multi-currency plans: one plan per currency and interval, its
// id recorded below per environment ("sandbox" in development, "live" in
// production). The script creates missing plans and prints the ids to paste
// here. It never changes a plan's price, which would reach its subscribers.
//
// A currency is offered to customers only once `offered` is true. Until then
// its prices exist at Stripe and PayPal but nothing sells them. Once it is,
// the sign-up page lists it and suggests it to visitors whose browser
// language points to it (app/dashboard/sign-up/currency.js). Run
// scripts/billing/stripe.js and paypal.js before offering a currency. The monthly price check (app/scheduler/check-prices.js)
// only looks at offered currencies.

// Stripe lets us choose the Product's id, so it is the same in every account
const STRIPE_PRODUCT = { id: "blot", name: "Blot" };

// PayPal lets us choose the catalog product's id too
const PAYPAL_PRODUCT = {
  id: "BLOT-SUBSCRIPTION",
  name: "Blot",
  type: "SERVICE",
  category: "SOFTWARE",
};

const LOOKUP_KEYS = { month: "blot_monthly", year: "blot_yearly" };

// The monthly price in each currency. `paypal` holds the plan ids for the
// monthly and yearly plan in that currency, per environment.
const CURRENCIES = {
  usd: {
    monthly: 600,
    offered: true,
    // Stripe's legacy Plans at the same price: subscribers on them switch
    // interval between them, and sign-ups fall back to them until the
    // lookup_key Prices exist (helper/stripe's priceFor). And the
    // environment variables production keeps the PayPal plan ids in, which
    // win over the ids below, as they did before this file.
    stripe: { month: "monthly_6", year: "yearly_72" },
    paypalEnv: {
      month: "BLOT_PAYPAL_MONTHLY_6",
      year: "BLOT_PAYPAL_YEARLY_72",
    },
    paypal: {
      month: { sandbox: "P-3VR122183T529305CM66DXII", live: null },
      year: { sandbox: "P-1K480898TX910074NM66DXNQ", live: null },
    },
  },
  gbp: {
    monthly: 500,
    offered: false,
    paypal: {
      month: { sandbox: "P-71Y32415YV010252UNMI7B7Q", live: null },
      year: { sandbox: "P-262182599L772471DNMI7B7Y", live: null },
    },
  },
  eur: {
    monthly: 600,
    offered: false,
    paypal: {
      month: { sandbox: "P-6RA55942G60756647NMI7B7Y", live: null },
      year: { sandbox: "P-1JV372605V9733912NMI7CAA", live: null },
    },
  },
  aud: {
    monthly: 1000,
    offered: false,
    paypal: {
      month: { sandbox: "P-00P90849EK2024634NMI7CAA", live: null },
      year: { sandbox: "P-38D84638DV019964ENMI7CAI", live: null },
    },
  },
  cad: {
    monthly: 900,
    offered: false,
    paypal: {
      month: { sandbox: "P-8DE77477DK226321ANMI7CAI", live: null },
      year: { sandbox: "P-72M2408312818305YNMI7CAQ", live: null },
    },
  },
  sek: {
    monthly: 7000,
    offered: false,
    paypal: {
      month: { sandbox: "P-42H71353018221615NMI7CAQ", live: null },
      year: { sandbox: "P-58823115HD713943DNMI7CAY", live: null },
    },
  },
  dkk: {
    monthly: 4500,
    offered: false,
    paypal: {
      month: { sandbox: "P-2B0107837U009781BNMI7CBA", live: null },
      year: { sandbox: "P-7AN960156B614025KNMI7CBA", live: null },
    },
  },
  nok: {
    monthly: 7000,
    offered: false,
    paypal: {
      month: { sandbox: "P-1MK998742L041130MNMI7CBI", live: null },
      year: { sandbox: "P-1VA24040JT046291VNMI7CBI", live: null },
    },
  },
  pln: {
    monthly: 3000,
    offered: false,
    paypal: {
      month: { sandbox: "P-3F2049402C4998151NMI7CBQ", live: null },
      year: { sandbox: "P-7371917077885894RNMI7CBQ", live: null },
    },
  },
  czk: {
    monthly: 16000,
    offered: false,
    paypal: {
      month: { sandbox: "P-1VT53871Y9464502VNMI7CBY", live: null },
      year: { sandbox: "P-9TY39857DF5101056NMI7CBY", live: null },
    },
  },
  chf: {
    monthly: 600,
    offered: false,
    paypal: {
      month: { sandbox: "P-69N33668SD4636817NMI7CCA", live: null },
      year: { sandbox: "P-7GB309630W517143RNMI7CCA", live: null },
    },
  },
  jpy: {
    monthly: 1100,
    offered: false,
    paypal: {
      month: { sandbox: "P-4E26474115198241CNMI7CCA", live: null },
      year: { sandbox: "P-8LW445135W7913711NMI7CCI", live: null },
    },
  },
  sgd: {
    monthly: 900,
    offered: false,
    paypal: {
      month: { sandbox: "P-93788931TK795372UNMI7CCI", live: null },
      year: { sandbox: "P-93P106992V125504BNMI7CCQ", live: null },
    },
  },
  nzd: {
    monthly: 1200,
    offered: false,
    paypal: {
      month: { sandbox: "P-4T1104028Y0619303NMI7CCQ", live: null },
      year: { sandbox: "P-9VH02135JC2360844NMI7CCY", live: null },
    },
  },
  hkd: {
    monthly: 5000,
    offered: false,
    paypal: {
      month: { sandbox: "P-97P89793LJ378140ENMI7CDA", live: null },
      year: { sandbox: "P-74F285017U477762ANMI7CDA", live: null },
    },
  },
};

// Older USD prices that existing subscribers still pay. Nothing sells them,
// and the scripts never create them: they are here so Blot recognises them.
// Stripe's are legacy Plans, by id; PayPal's ids are in production's
// environment variables. Each monthly plan is followed by its yearly
// counterpart, which a subscriber switching interval moves to.
const LEGACY = [
  { interval: "month", amount: 200, stripe: "monthly_2" },
  { interval: "year", amount: 2000, stripe: "yearly_20" },
  { interval: "month", amount: 300, stripe: "monthly_3" },
  { interval: "year", amount: 3000, stripe: "yearly_30" },
  {
    interval: "month",
    amount: 400,
    stripe: "monthly_4",
    paypalEnv: "BLOT_PAYPAL_MONTHLY_4",
  },
  {
    interval: "year",
    amount: 4400,
    stripe: "yearly_44",
    paypalEnv: "BLOT_PAYPAL_YEARLY_44",
  },
  {
    interval: "month",
    amount: 500,
    stripe: "monthly_5",
    paypalEnv: "BLOT_PAYPAL_MONTHLY_5",
  },
  {
    interval: "year",
    amount: 5500,
    stripe: "yearly_55",
    paypalEnv: "BLOT_PAYPAL_YEARLY_55",
  },
];

module.exports = {
  STRIPE_PRODUCT,
  PAYPAL_PRODUCT,
  LOOKUP_KEYS,
  CURRENCIES,
  LEGACY,
};
