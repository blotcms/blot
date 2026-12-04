const prettyNumber = require("helper/prettyNumber");
const ensure = require("helper/ensure");

// Currencies with no minor unit, as Stripe and PayPal count them, among the
// ones the price list (config/billing/prices.js) uses
const ZERO_DECIMAL = ["jpy"];

function decimals(currency) {
  return ZERO_DECIMAL.includes(String(currency || "usd").toLowerCase()) ? 0 : 2;
}

// An amount in the currency's minor units, as Stripe and PayPal count them,
// for people to read: "$6", "$6.50", "€6", "£5", "¥1,100". Whole amounts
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

  return new Intl.NumberFormat("en", {
    style: "currency",
    currency: currency.toUpperCase(),
    minimumFractionDigits: whole ? 0 : places,
    maximumFractionDigits: whole ? 0 : places,
  }).format(units);
}

module.exports = prettyPrice;
module.exports.decimals = decimals;
