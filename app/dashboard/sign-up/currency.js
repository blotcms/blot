// Which currency prices are shown in: the one the visitor picked, when the
// price list offers it, otherwise one suggested from the country their IP
// address is in, otherwise USD. Only currencies the price list
// (config/billing/prices.js) marks as offered are ever chosen. A pick comes
// from the sign-up page's menu or the public footer's (js/currency.js),
// which keeps it in the "currency" cookie.
//
// The suggestion uses helper/geoip, a database on disk: nothing about the
// visitor is stored, and it is only a suggestion that the page lets them
// change. USD is always the cheapest price (#3096), so a pick never costs
// Blot anything.
const plans = require("models/plans");
const geoip = require("helper/geoip");

const EURO = [
  "AT",
  "BE",
  "CY",
  "DE",
  "EE",
  "ES",
  "FI",
  "FR",
  "GR",
  "HR",
  "IE",
  "IT",
  "LT",
  "LU",
  "LV",
  "MT",
  "NL",
  "PT",
  "SI",
  "SK",
];

const BY_COUNTRY = {
  GB: "gbp",
  AU: "aud",
  CA: "cad",
  SE: "sek",
  DK: "dkk",
  NO: "nok",
  PL: "pln",
  CZ: "czk",
  CH: "chf",
  LI: "chf",
  JP: "jpy",
  SG: "sgd",
  NZ: "nzd",
  HK: "hkd",
};

for (const country of EURO) BY_COUNTRY[country] = "eur";

// The currency suggested for a country code, offered or not, or null
function fromCountry(country) {
  if (typeof country !== "string") return null;
  return BY_COUNTRY[country.toUpperCase()] || null;
}

// The offered currency suggested for this request, USD when none is
function suggest(req) {
  // No lookup while USD is the only currency
  if (plans.offeredCurrencies().length < 2) return "usd";

  const currency = fromCountry(geoip.country(req && req.ip));

  return currency && plans.isOffered(currency) ? currency : "usd";
}

function offered(picked) {
  return typeof picked === "string" && plans.isOffered(picked)
    ? picked.toLowerCase()
    : null;
}

// The currency picked on a page, then the one kept in the cookie, when
// offered, else the suggestion
function choose(req, picked) {
  return (
    offered(picked) ||
    offered(req && req.cookies && req.cookies.currency) ||
    suggest(req)
  );
}

module.exports = { suggest, choose, fromCountry, offered };
