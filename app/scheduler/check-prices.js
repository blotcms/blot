// Checks once a month that every price Blot offers in another currency still
// earns more than the USD price: USD is always the cheapest price (#3096).
// Each price is converted at the European Central Bank's latest reference
// rates, less the costlier provider's conversion fee (PayPal's 4%), and the
// maintainer is emailed about any that no longer beat USD, with a new round
// price that does, with headroom for the rate to move.
//
// Only currencies the price list (config/billing/prices.js) offers are
// checked, so with none offered this does nothing at all.
//
// Print the report for every currency in the list, offered or not, without
// sending email:
//   NODE_PATH=app node app/scheduler/check-prices.js --all
const fetch = require("node-fetch");
const email = require("../helper/email");
const clfdate = require("../helper/clfdate");
const prices = require("../../config/billing/prices");
const plans = require("../models/plans");

// A fixed, trusted URL that Blot asks for itself, so it is fetched directly
// rather than through the sandbox, which is for URLs people give Blot
const ECB_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";

// PayPal's conversion fee for goods and services, the costlier of the two
const FEE = 0.04;

// A suggested price clears the USD price by this much after the fee, so a
// small move in the rate doesn't bring it straight back
const HEADROOM = 0.05;

const TIMEOUT_MS = 30 * 1000;

// ECB's daily XML: units of each currency per euro, as { USD: 1.08, ... },
// with EUR itself 1
function parseRates(xml) {
  const rates = { EUR: 1 };
  const pattern = /currency=['"]([A-Z]{3})['"]\s+rate=['"]([0-9.]+)['"]/g;
  let match;

  while ((match = pattern.exec(xml))) rates[match[1]] = parseFloat(match[2]);

  const date = /time=['"](\d{4}-\d{2}-\d{2})['"]/.exec(xml);

  if (!rates.USD) throw new Error("No USD rate in the ECB's reference rates");

  return { rates, date: date ? date[1] : null };
}

async function fetchRates() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const response = await fetch(ECB_URL, { signal: controller.signal });
    if (!response.ok)
      throw new Error("ECB reference rates: HTTP " + response.status);
    return parseRates(await response.text());
  } finally {
    clearTimeout(timer);
  }
}

// The smallest round amount, in whole units, at or above `units`: whole
// units below 20, then fives below 100, then tens below 1,000, and so on
function roundUp(units) {
  let step = 1;
  if (units >= 20 && units < 100) step = 5;
  if (units >= 100) step = Math.pow(10, Math.floor(Math.log10(units)) - 1);
  return Math.ceil(units / step - 1e-9) * step;
}

// For each currency: its monthly price in USD cents at these rates, what is
// left after the fee, and whether that still beats the USD price. A yearly
// price is twelve monthly ones, so the monthly price decides both.
function check({ currencies, rates, fee = FEE, headroom = HEADROOM }) {
  const usd = currencies.usd.monthly;
  const results = [];

  for (const [currency, entry] of Object.entries(currencies)) {
    if (currency === "usd") continue;

    const code = currency.toUpperCase();
    const rate = rates[code];
    const places = plans.decimals(currency);
    const units = entry.monthly / Math.pow(10, places);

    if (!rate) {
      results.push({ currency, monthly: entry.monthly, missingRate: true });
      continue;
    }

    // Units of this currency per US dollar
    const perDollar = rate / rates.USD;
    const usdCents = (units / perDollar) * 100;
    const net = usdCents * (1 - fee);
    const beats = net > usd;

    const result = {
      currency,
      monthly: entry.monthly,
      price: plans.format(entry.monthly, currency),
      usdCents: Math.round(usdCents),
      net: Math.round(net),
      beats,
    };

    if (!beats) {
      const needed = ((usd * (1 + headroom)) / (1 - fee) / 100) * perDollar;
      const suggested = roundUp(needed) * Math.pow(10, places);
      result.suggested = suggested;
      result.suggestedPrice = plans.format(suggested, currency);
    }

    results.push(result);
  }

  return results;
}

// The offered currencies, with USD, from the price list
function offeredCurrencies(currencies = prices.CURRENCIES) {
  const offered = {};
  for (const [currency, entry] of Object.entries(currencies))
    if (currency === "usd" || entry.offered) offered[currency] = entry;
  return offered;
}

// Resolves to { checked, flagged, date }. Emails the maintainer when a price
// no longer beats USD (or has no rate to check it with).
async function main({
  currencies = offeredCurrencies(),
  getRates = fetchRates,
  send = email.PRICE_CHECK,
} = {}) {
  if (Object.keys(currencies).length < 2)
    return { checked: 0, flagged: [], date: null };

  const { rates, date } = await getRates();
  const results = check({ currencies, rates });
  const flagged = results.filter((result) => !result.beats);

  console.log(
    clfdate(),
    "Price check:",
    results.length,
    "currencies at the ECB's rates of",
    date + ",",
    flagged.length,
    "no longer beat USD"
  );

  if (flagged.length) {
    await send(null, {
      date,
      usdPrice: plans.format(currencies.usd.monthly, "usd"),
      feePercent: Math.round(FEE * 100),
      headroomPercent: Math.round(HEADROOM * 100),
      flagged: flagged.map((result) =>
        Object.assign({}, result, {
          code: result.currency.toUpperCase(),
          usdValue:
            result.net === undefined ? null : plans.format(result.net, "usd"),
        })
      ),
    });
  }

  return { checked: results.length, flagged, date };
}

module.exports = main;
module.exports.check = check;
module.exports.parseRates = parseRates;
module.exports.fetchRates = fetchRates;
module.exports.roundUp = roundUp;
module.exports.offeredCurrencies = offeredCurrencies;

if (require.main === module) {
  const all = process.argv.includes("--all");

  fetchRates()
    .then(({ rates, date }) => {
      const currencies = all ? prices.CURRENCIES : offeredCurrencies();
      console.log("ECB reference rates of", date);
      for (const result of check({ currencies, rates })) {
        if (result.missingRate) {
          console.log(result.currency, "has no ECB rate");
          continue;
        }
        console.log(
          result.price.padEnd(10),
          "=",
          plans.format(result.usdCents, "usd").padEnd(7),
          "nets",
          plans.format(result.net, "usd").padEnd(7),
          result.beats ? "ok" : "BELOW USD, suggest " + result.suggestedPrice
        );
      }
      process.exit(0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
