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
// visitors in a country that uses it see prices and pay in it
// (app/dashboard/sign-up/currency.js). Run scripts/billing/stripe.js and
// paypal.js before offering a currency. The monthly price check
// (app/scheduler/check-prices.js) only looks at offered currencies.
//
// A currency PayPal can't take has `paypal: false`: paypal.js makes no plans
// for it, and the sign-up form offers only cards in it.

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
      month: {
        sandbox: "P-3VR122183T529305CM66DXII",
        live: "P-9DL79193350367417M66DS3A",
      },
      year: {
        sandbox: "P-1K480898TX910074NM66DXNQ",
        live: "P-4E687241EG357521TM66DTIY",
      },
    },
  },
  gbp: {
    monthly: 500,
    offered: true,
    paypal: {
      month: {
        sandbox: "P-71Y32415YV010252UNMI7B7Q",
        live: "P-8V831715TW8625541NMJMCKQ",
      },
      year: {
        sandbox: "P-262182599L772471DNMI7B7Y",
        live: "P-0Y672621MH4267901NMJMCKQ",
      },
    },
  },
  eur: {
    monthly: 600,
    offered: true,
    paypal: {
      month: {
        sandbox: "P-6RA55942G60756647NMI7B7Y",
        live: "P-74G14226DM6084422NMJMCKQ",
      },
      year: {
        sandbox: "P-1JV372605V9733912NMI7CAA",
        live: "P-06Y86065S8990553XNMJMCKQ",
      },
    },
  },
  aud: {
    monthly: 1000,
    offered: true,
    paypal: {
      month: {
        sandbox: "P-00P90849EK2024634NMI7CAA",
        live: "P-7HB18893D0107702MNMJMCKY",
      },
      year: {
        sandbox: "P-38D84638DV019964ENMI7CAI",
        live: "P-6VM124369B1714021NMJMCKY",
      },
    },
  },
  cad: {
    monthly: 900,
    offered: true,
    paypal: {
      month: {
        sandbox: "P-8DE77477DK226321ANMI7CAI",
        live: "P-1DT92066SF5745303NMJMCKY",
      },
      year: {
        sandbox: "P-72M2408312818305YNMI7CAQ",
        live: "P-1YT58595P1576742UNMJMCKY",
      },
    },
  },
  sek: {
    monthly: 7000,
    offered: true,
    paypal: {
      month: {
        sandbox: "P-42H71353018221615NMI7CAQ",
        live: "P-5UB04746GT023131RNMJMCKY",
      },
      year: {
        sandbox: "P-58823115HD713943DNMI7CAY",
        live: "P-4XG88006RD9058735NMJMCLA",
      },
    },
  },
  dkk: {
    monthly: 4500,
    offered: true,
    paypal: {
      month: {
        sandbox: "P-2B0107837U009781BNMI7CBA",
        live: "P-8AC23520FS276191ANMJMCLA",
      },
      year: {
        sandbox: "P-7AN960156B614025KNMI7CBA",
        live: "P-29H05151RE481961PNMJMCLA",
      },
    },
  },
  nok: {
    monthly: 7000,
    offered: true,
    paypal: {
      month: {
        sandbox: "P-1MK998742L041130MNMI7CBI",
        live: "P-1NY153282R129470SNMJMCLA",
      },
      year: {
        sandbox: "P-1VA24040JT046291VNMI7CBI",
        live: "P-1VB31785RF7739027NMJMCLI",
      },
    },
  },
  pln: {
    monthly: 3000,
    offered: true,
    paypal: {
      month: {
        sandbox: "P-3F2049402C4998151NMI7CBQ",
        live: "P-2EW19610VH0474439NMJMCLI",
      },
      year: {
        sandbox: "P-7371917077885894RNMI7CBQ",
        live: "P-2D5617771H7321047NMJMCLI",
      },
    },
  },
  czk: {
    monthly: 16000,
    offered: true,
    paypal: {
      month: {
        sandbox: "P-1VT53871Y9464502VNMI7CBY",
        live: "P-39J95021PE5202142NMJMCLI",
      },
      year: {
        sandbox: "P-9TY39857DF5101056NMI7CBY",
        live: "P-4J329776F1436451ENMJMCLI",
      },
    },
  },
  chf: {
    monthly: 600,
    offered: true,
    paypal: {
      month: {
        sandbox: "P-69N33668SD4636817NMI7CCA",
        live: "P-8JC39674X83065007NMJMCLQ",
      },
      year: {
        sandbox: "P-7GB309630W517143RNMI7CCA",
        live: "P-8JS35784FG6132053NMJMCLQ",
      },
    },
  },
  jpy: {
    monthly: 1100,
    offered: true,
    paypal: {
      month: {
        sandbox: "P-4E26474115198241CNMI7CCA",
        live: "P-6EF06067F0468722YNMJMCLQ",
      },
      year: {
        sandbox: "P-8LW445135W7913711NMI7CCI",
        live: "P-01A3966630469123YNMJMCLQ",
      },
    },
  },
  sgd: {
    monthly: 900,
    offered: true,
    paypal: {
      month: {
        sandbox: "P-93788931TK795372UNMI7CCI",
        live: "P-3F385364G03148216NMJMCLQ",
      },
      year: {
        sandbox: "P-93P106992V125504BNMI7CCQ",
        live: "P-89G83308R2587034YNMJMCLY",
      },
    },
  },
  nzd: {
    monthly: 1200,
    offered: true,
    paypal: {
      month: {
        sandbox: "P-4T1104028Y0619303NMI7CCQ",
        live: "P-3GB66871XS012492BNMJMCLY",
      },
      year: {
        sandbox: "P-9VH02135JC2360844NMI7CCY",
        live: "P-8UR48046K85626324NMJMCLY",
      },
    },
  },
  hkd: {
    monthly: 5000,
    offered: true,
    paypal: {
      month: {
        sandbox: "P-97P89793LJ378140ENMI7CDA",
        live: "P-80509428S57893601NMJMCLY",
      },
      year: {
        sandbox: "P-74F285017U477762ANMI7CDA",
        live: "P-0CB63765GC988960BNMJMCLY",
      },
    },
  },
  // Cards only: PayPal takes rupees only between accounts in India. Renewals
  // charge Indian cards through an e-mandate, which Stripe registers on the
  // first payment (#3246).
  inr: {
    monthly: 60000,
    offered: true,
    paypal: false,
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
