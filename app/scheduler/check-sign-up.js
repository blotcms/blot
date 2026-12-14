// Checks every hour that the live sign-up page can take a payment (#3341),
// so a quiet stretch without sign-ups can be told apart from a broken form.
// It loads the page the way a visitor's browser would, from outside, and
// checks:
//
// - the page answers 200 with the payment form, its CSRF token and fields
// - every script on it loads, Stripe's included
// - Stripe accepts the publishable key, in the same mode as the secret key
// - Stripe has a monthly Price for every offered currency
// - PayPal accepts the client id (its script) and the secret (a token)
//
// It creates nothing and charges nothing. The maintainer is emailed when a
// problem appears, changes or clears, and once a day while one lasts. A
// problem is only reported if a second run a little later finds it too, so
// a blip in the network doesn't send an email.
//
// Print the report without sending email:
//   NODE_PATH=app node app/scheduler/check-sign-up.js
const cheerio = require("cheerio");
const fetch = require("node-fetch");
const config = require("config");
const client = require("models/client");
const plans = require("models/plans");
const stripe = require("helper/stripe");

const STATE_KEY = "blot:sign-up:check";
const DAY = 24 * 60 * 60 * 1000;
const RETRY_AFTER_MS = 60 * 1000;
const TIMEOUT_MS = 20 * 1000;

const signUpURL = () => config.protocol + config.host + "/sites/sign-up";

// Never put a key or secret in a problem: the email is plain text
async function checkOnce({ fetch: fetchImpl = fetch } = {}) {
  const problems = [];
  const get = (url, options = {}) =>
    fetchImpl(url, {
      timeout: TIMEOUT_MS,
      ...options,
      headers: { "User-Agent": "Blot sign-up check", ...options.headers },
    });

  // Each problem is what was checked and what was wrong with it
  const problem = (what, message) => problems.push({ what, message });

  // A check that throws is reported with its message
  const attempt = async (what, fn) => {
    try {
      await fn();
    } catch (err) {
      problem(what, err.message);
    }
  };

  let $;
  const url = signUpURL();

  await attempt("The sign-up page", async () => {
    const res = await get(url, { redirect: "manual" });
    if (res.status !== 200)
      throw new Error(
        `answered ${res.status}` +
          (res.headers.get("location")
            ? ` to ${res.headers.get("location")}`
            : "")
      );
    $ = cheerio.load(await res.text());
  });

  // The rest reads the page; Stripe's prices and PayPal's secret don't
  if ($) {
    const form = $("form#payment-form");
    const key = form.attr("data-stripe-key") || "";
    const currency = $("input[name=currency]").attr("value") || "";

    if (!form.length) problem("The sign-up page", "has no payment form");
    if (!$("input[name=_csrf]").attr("value"))
      problem("The payment form", "has no CSRF token");
    if (
      !$("input[name=email]").length ||
      !$("input[name=paymentMethod]").length
    )
      problem("The payment form", "is missing its email or card field");
    if (form.length && !plans.isOffered(currency))
      problem(
        "The payment form",
        `is in ${currency || "no currency"}, which isn't offered`
      );

    // Each script the page runs, and Stripe's, which the form's own loads
    const scripts = new Set(["https://js.stripe.com/v3/"]);
    $("script[src]").each((i, el) =>
      scripts.add(new URL($(el).attr("src"), url).href)
    );

    for (const src of scripts) {
      await attempt(`The script ${src}`, async () => {
        const res = await get(src);
        if (res.status !== 200) throw new Error(`answered ${res.status}`);
        if (!(await res.text()).trim()) throw new Error("is empty");
      });
    }

    await attempt("Stripe's publishable key", async () => {
      if (!key) throw new Error("is not on the page");
      if (key !== config.stripe.key)
        throw new Error("on the page is not the configured one");

      const secret = config.stripe.secret || "";
      const live = (s) => /_live_/.test(s);
      if (secret && live(key) !== live(secret))
        throw new Error(
          "is not in the same mode (live or test) as the secret key"
        );

      // A PaymentMethod with no card: Stripe answers 400 for a key it
      // accepts and 401 for one it doesn't, and makes nothing either way
      const res = await get("https://api.stripe.com/v1/payment_methods", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + key,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "type=card",
      });
      if (res.status === 401 || res.status === 403)
        throw new Error(`was refused by Stripe (${res.status})`);
      if (res.status >= 500)
        throw new Error(`could not be checked: Stripe answered ${res.status}`);
    });

    const paypalSrc = form.attr("data-paypal-src");

    if (paypalSrc) {
      await attempt("PayPal's script", async () => {
        const res = await get(paypalSrc);
        if (res.status !== 200)
          throw new Error(
            `answered ${res.status}, so PayPal may not accept the client id`
          );
      });
    }
  }

  // The Price must charge in the currency, as its own or as one of its
  // currency_options: priceFor finds a Price by its lookup key alone
  for (const currency of plans.offeredCurrencies()) {
    await attempt(`Stripe's monthly Price in ${currency}`, async () => {
      const id = await stripe.priceFor(plans.current("month", currency));
      const price = await stripe
        .client()
        .prices.retrieve(id, { expand: ["currency_options"] });
      if (
        price.currency !== currency &&
        !(price.currency_options && price.currency_options[currency])
      )
        throw new Error(`${id} has no amount in ${currency}`);
    });
  }

  // PayPal is offered wherever a plan has a PayPal plan id, and confirming
  // a subscription needs the client id and secret
  const paypalOffered = plans
    .offeredCurrencies()
    .some((currency) => plans.current("month", currency).paypal.length);

  if (paypalOffered) {
    await attempt("PayPal's client id and secret", async () => {
      if (!config.paypal.client_id || !config.paypal.secret)
        throw new Error("are not both set, but PayPal is offered");

      const res = await get(config.paypal.api_base + "/v1/oauth2/token", {
        method: "POST",
        headers: {
          Authorization:
            "Basic " +
            Buffer.from(
              config.paypal.client_id + ":" + config.paypal.secret
            ).toString("base64"),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "grant_type=client_credentials",
      });
      if (res.status !== 200)
        throw new Error(`were refused for a token (${res.status})`);
    });
  }

  return problems;
}

const format = ({ what, message }) => `${what}: ${message}`;

// The problems found on two runs a little apart: only what failed both
// times, as the second run found it
async function check(options = {}) {
  const wait = options.wait || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const first = await checkOnce(options);

  if (!first.length) return [];

  await wait(RETRY_AFTER_MS);

  const second = await checkOnce(options);
  const failedFirst = new Set(first.map((problem) => problem.what));
  return second.filter((problem) => failedFirst.has(problem.what));
}

// Checks, then emails the maintainer when what failed differs from the last
// run, or once a day while it lasts. Resolves to what it found
async function run({ sendEmail, now = Date.now(), ...options }) {
  const problems = await check(options);
  const failing = [...new Set(problems.map((problem) => problem.what))].sort();

  let last = null;
  try {
    last = JSON.parse(await client.get(STATE_KEY));
  } catch (err) {
    // Unreadable: start afresh
  }
  if (!last || !Array.isArray(last.failing))
    last = { failing: [], emailedAt: 0 };

  const changed = JSON.stringify(failing) !== JSON.stringify(last.failing);
  const reminder = failing.length > 0 && now - last.emailedAt >= DAY;
  const send = changed || reminder;

  if (send)
    await sendEmail({
      url: signUpURL(),
      problems: problems.map(format),
      count: problems.length,
      fixed: problems.length === 0,
    });

  await client.set(
    STATE_KEY,
    JSON.stringify({ failing, emailedAt: send ? now : last.emailedAt })
  );

  return { problems: problems.map(format), sent: send };
}

module.exports = run;
module.exports.check = check;
module.exports.checkOnce = checkOnce;
module.exports.STATE_KEY = STATE_KEY;

if (require.main === module) {
  checkOnce()
    .then((problems) => {
      console.log(
        problems.length ? problems.map(format).join("\n") : "No problems found"
      );
      process.exit(0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
