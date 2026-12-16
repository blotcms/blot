// Which currency prices are shown and charged in: one suggested from the
// country the visitor's IP address is in, when the price list
// (config/billing/prices.js) offers it, otherwise USD. There is no menu or
// cookie to choose another (#3113).
//
// The suggestion uses helper/geoip, a database on disk: nothing about the
// visitor is stored. USD is always the cheapest price (#3096).
const plans = require("../../models/plans");
const geoip = require("../../helper/geoip");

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
  IN: "inr",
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

module.exports = { suggest, fromCountry };
