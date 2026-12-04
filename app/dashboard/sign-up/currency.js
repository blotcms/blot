// Which currency the sign-up page prices Blot in: the one the visitor picked,
// when the price list offers it, otherwise one suggested from where they
// seem to be, otherwise USD. Only currencies the price list
// (config/billing/prices.js) marks as offered are ever chosen.
//
// Blogs and the dashboard reach the openresty proxy directly, with no CDN
// in front to say which country a request came from, and the proxy loads
// no GeoIP database. So the suggestion comes from the region in the
// browser's Accept-Language header (en-GB, de-AT), or failing that from a
// language spoken mostly in one currency's country (ja, sv). It is only a
// suggestion: the page lets people change it.
const plans = require("models/plans");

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

// Languages whose speakers mostly pay in one of the price list's
// currencies, for an Accept-Language with no region
const BY_LANGUAGE = {
  ja: "jpy",
  sv: "sek",
  da: "dkk",
  nb: "nok",
  nn: "nok",
  no: "nok",
  pl: "pln",
  cs: "czk",
  fi: "eur",
  et: "eur",
  lv: "eur",
  lt: "eur",
  sk: "eur",
  sl: "eur",
  el: "eur",
  hr: "eur",
  mt: "eur",
};

// The language tags of an Accept-Language header, most preferred first
function languages(header) {
  if (typeof header !== "string") return [];

  return header
    .split(",")
    .map((part, index) => {
      const [tag, ...params] = part.trim().split(";");
      const q = params
        .map((param) => /^\s*q=([0-9.]+)\s*$/.exec(param))
        .find(Boolean);
      return { tag: tag.trim(), q: q ? parseFloat(q[1]) : 1, index };
    })
    .filter((entry) => entry.tag && entry.tag !== "*" && entry.q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index)
    .map((entry) => entry.tag);
}

// The currency suggested by an Accept-Language header, offered or not, or
// null when it suggests none
function fromAcceptLanguage(header) {
  for (const tag of languages(header)) {
    const parts = tag.split("-");
    const region = parts.slice(1).find((part) => /^[a-z]{2}$/i.test(part));

    if (region) {
      const currency = BY_COUNTRY[region.toUpperCase()];
      if (currency) return currency;
      // A region we don't price for (en-US, en-IN) settles it: USD
      return null;
    }

    const currency = BY_LANGUAGE[parts[0].toLowerCase()];
    if (currency) return currency;
  }

  return null;
}

// The offered currency suggested for this request, USD when none is
function suggest(req) {
  const currency = fromAcceptLanguage(
    req && req.headers && req.headers["accept-language"]
  );

  return currency && plans.isOffered(currency) ? currency : "usd";
}

// The currency picked on the page, when it is offered, else the suggestion
function choose(req, picked) {
  if (typeof picked === "string" && plans.isOffered(picked))
    return picked.toLowerCase();

  return suggest(req);
}

module.exports = { suggest, choose, fromAcceptLanguage };
