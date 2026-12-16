// Formats an amount of money in any currency: "$6", "$21.34", "£5",
// "€6.50", "CA$9", "¥1,100". Whole amounts drop their decimals, as
// prettyPrice does for dollars. Stripe gives amounts in the currency's
// smallest unit (cents, pence; whole yen), PayPal as decimal strings in the
// main unit ("9.99"), so there is one function for each.

// Currencies Stripe counts in whole units rather than hundredths
// (https://docs.stripe.com/currencies#zero-decimal)
const ZERO_DECIMAL = new Set([
  "bif",
  "clp",
  "djf",
  "gnf",
  "jpy",
  "kmf",
  "krw",
  "mga",
  "pyg",
  "rwf",
  "ugx",
  "vnd",
  "vuv",
  "xaf",
  "xof",
  "xpf",
]);

const formatters = new Map();

function formatter(currency, whole) {
  const key = currency + (whole ? ":whole" : "");
  if (!formatters.has(key)) {
    formatters.set(
      key,
      new Intl.NumberFormat("en-US", {
        style: "currency",
        currency,
        minimumFractionDigits: whole ? 0 : undefined,
        maximumFractionDigits: whole ? 0 : undefined,
      })
    );
  }
  return formatters.get(key);
}

function formatMoney(amount, currency, { fixed = false } = {}) {
  if (typeof amount !== "number" || !isFinite(amount))
    throw new TypeError("formatMoney needs a number, not " + amount);
  if (typeof currency !== "string" || !/^[a-z]{3}$/i.test(currency))
    throw new TypeError("formatMoney needs a currency code, not " + currency);

  currency = currency.toUpperCase();
  // fixed: always the currency's usual digits, "$6.00" rather than "$6"
  const whole = !fixed && Number.isInteger(amount);

  try {
    return formatter(currency, whole).format(amount);
  } catch (err) {
    // A code Intl doesn't know: show the number and the code
    return amount.toFixed(whole ? 0 : 2) + " " + currency;
  }
}

// From Stripe's smallest unit: formatMoney.fromMinor(2134, "usd") is "$21.34"
formatMoney.fromMinor = function (amount, currency, options) {
  if (typeof currency !== "string")
    throw new TypeError("formatMoney needs a currency code, not " + currency);
  const divisor = ZERO_DECIMAL.has(currency.toLowerCase()) ? 1 : 100;
  return formatMoney(amount / divisor, currency, options);
};

module.exports = formatMoney;
