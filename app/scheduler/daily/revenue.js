const User = require("../../models/user");
const extend = require("../../models/user/extend");
const prettyPrice = require("../../helper/prettyPrice");
const prettyNumber = require("../../helper/prettyNumber");
const clfdate = require("../../helper/clfdate");
const prices = require("../../../config/billing/prices");

// Converts an amount in a currency's minor units to US cents. `rates` are
// the ECB's units of each currency per euro (check-prices.js), or null when
// they couldn't be fetched: then each currency counts at the ratio of its
// price to the USD price in the price list (config/billing/prices.js), a
// static fallback that slightly understates it, since every price is set
// above the USD one.
function toUSDCents(amount, currency, rates) {
  currency = String(currency || "usd").toLowerCase();

  if (currency === "usd" || !amount) return amount;

  const code = currency.toUpperCase();

  if (rates && rates[code] && rates.USD) {
    const units = amount / Math.pow(10, prettyPrice.decimals(currency));
    return (units / (rates[code] / rates.USD)) * 100;
  }

  const entry = prices.CURRENCIES[currency];

  if (!entry) return 0;

  return amount * (prices.CURRENCIES.usd.monthly / entry.monthly);
}

async function main({ getRates = defaultRates } = {}) {
  var annual_recurring_revenue = 0;
  var annual_billed_revenue = 0;
  var paypal_annual_recurring_revenue = 0;
  var total_active_blogs = 0;
  var total_active_blogs_paypal = 0;
  var total_customers = 0;
  var total_customers_paypal = 0;

  const uids = await User.getAllIds();
  const users = await Promise.all(uids.map((uid) => User.getById(uid)));

  const subscribed = users
    .filter(Boolean)
    .map((user) => extend(user))
    .filter((user) => !user.isDisabled && user.isSubscribed);

  // Rates are only fetched when someone pays in another currency
  const needsRates = subscribed.some(
    (user) => user.currency && user.currency !== "usd" && user.totalFee
  );

  let rates = null;

  if (needsRates) {
    try {
      rates = (await getRates()).rates;
    } catch (err) {
      console.log(
        clfdate(),
        "Revenue: no exchange rates, counting other currencies at the price list's ratios:",
        err.message
      );
    }
  }

  subscribed.forEach(function (user) {
    const fee = toUSDCents(user.totalFee, user.currency, rates);

    total_customers++;
    total_active_blogs += user.pretty.amount;

    if (user.isMonthly === false) {
      annual_recurring_revenue += fee;
      annual_billed_revenue += fee;
    } else {
      annual_recurring_revenue += fee * 12;
    }

    if (user.paypal.status) {
      total_customers_paypal++;
      total_active_blogs_paypal += user.pretty.amount;
      paypal_annual_recurring_revenue += user.isMonthly ? fee * 12 : fee;
    }
  });

  return {
    total_customers_paypal,
    total_active_blogs_paypal,
    paypal_percentage:
      (
        (paypal_annual_recurring_revenue / annual_recurring_revenue) *
        100
      ).toFixed(0) + "%",
    annual_percentage:
      ((annual_billed_revenue / annual_recurring_revenue) * 100).toFixed(0) +
      "%",
    annual_recurring_revenue: prettyPrice(
      Math.floor(annual_recurring_revenue / 100) * 100
    ),
    monthly_recurring_revenue: prettyPrice(
      Math.floor(Math.floor(annual_recurring_revenue / 12) / 100) * 100
    ),
    total_customers: prettyNumber(total_customers),
    sites_per_customer: (total_customers
      ? total_active_blogs / total_customers
      : 0
    ).toFixed(1),
    total_active_blogs: prettyNumber(total_active_blogs),
  };
}

// The ECB's reference rates, as the monthly price check fetches them
function defaultRates() {
  return require("../check-prices").fetchRates();
}

module.exports = main;
module.exports.toUSDCents = toUSDCents;
if (require.main === module) require("./cli")(main);
