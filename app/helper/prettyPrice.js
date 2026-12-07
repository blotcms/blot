const prettyNumber = require("helper/prettyNumber");
const ensure = require("helper/ensure");

// Currencies with no minor unit, as Stripe and PayPal count them, among the
// ones the price list (config/billing/prices.js) uses
const ZERO_DECIMAL = ["jpy"];

// How each currency is written, after the retailers in its home country:
// "70 kr", "45 kr.", "25 zł", "150 Kč", "CHF 6". The euro is written as in
// Ireland, "€6.50", the English form, so pages and emails match wherever
// the customer is. Dollars outside the US keep their prefix ("A$9",
// "CA$8"), as Apple's Australian store does, so they are never taken for
// USD. Anything not listed is written in English.
const LOCALES = {
  eur: "en-IE",
  gbp: "en-GB",
  sek: "sv-SE",
  dkk: "da-DK",
  nok: "nb-NO",
  pln: "pl-PL",
  czk: "cs-CZ",
  chf: "de-CH",
  jpy: "en-JP",
  inr: "en-IN",
};

function decimals(currency) {
  return ZERO_DECIMAL.includes(String(currency || "usd").toLowerCase()) ? 0 : 2;
}

// An amount in the currency's minor units, as Stripe and PayPal count them,
// for people to read: "$6", "$6.50", "€6", "£5", "¥1,100", "70 kr". Whole amounts
// drop their minor unit, unless options.minorUnits is set ("$6.00"). USD
// unless a currency is given.
function prettyPrice(amount, currency, options) {
  ensure(amount, "number");

  currency = String(currency || "usd").toLowerCase();
  options = options || {};

  if (currency === "usd") {
    var price = (amount / 100).toFixed(2);

    if (price.slice(-2) === "00" && !options.minorUnits)
      price = price.slice(0, -3);

    price = prettyNumber(price);

    return "$" + price;
  }

  const places = decimals(currency);
  const units = amount / Math.pow(10, places);
  const whole = Number.isInteger(units) && !options.minorUnits;

  return new Intl.NumberFormat(LOCALES[currency] || "en", {
    style: "currency",
    currency: currency.toUpperCase(),
    minimumFractionDigits: whole ? 0 : places,
    maximumFractionDigits: whole ? 0 : places,
  }).format(units);
}

module.exports = prettyPrice;
module.exports.decimals = decimals;
