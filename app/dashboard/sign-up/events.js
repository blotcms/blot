// What happens on the sign-up form, counted by the hour, so a quiet stretch
// without sign-ups can be told apart from a broken form (#3341). The daily
// email sums the counts (scheduler/daily/sign-ups.js), and a failure that
// isn't the customer's emails the maintainer, at most once an hour.
//
// Counted:
//   tried    a payment sent: the card form posted, or PayPal sent someone back
//   declined the card or PayPal refused it, or the customer's details were
//            refused (shown to them on the form)
//   failed   something on Blot's side or Stripe's or PayPal's went wrong
//   created  an account was made
//
// Counting never holds up or breaks sign-up: errors are logged, not thrown.
const client = require("models/client");
const clfdate = require("helper/clfdate");
const email = require("helper/email");

const KINDS = ["tried", "declined", "failed", "created"];

// Kept a little over a week, for the daily email's weekly totals
const KEEP_SECONDS = 8 * 24 * 60 * 60;
const ALERT_SECONDS = 60 * 60;
const HOUR = 60 * 60 * 1000;

const ALERTED_KEY = "blot:sign-up:alerted";
const hourKey = (ms) =>
  "blot:sign-up:events:" + new Date(ms).toISOString().slice(0, 13);

async function count(kind) {
  const key = hourKey(Date.now());

  try {
    await client.multi().hIncrBy(key, kind, 1).expire(key, KEEP_SECONDS).exec();
  } catch (err) {
    console.error(clfdate(), "Sign up: could not count", kind, err.message);
  }
}

// Something went wrong that the customer can't fix by trying another card:
// logged, counted and emailed. step is where it happened, such as "payment"
async function failed(err, { step, email: customer } = {}) {
  console.error(clfdate(), "Sign up failed at", step, err);

  await count("failed");

  try {
    const first = await client.set(ALERTED_KEY, String(Date.now()), {
      NX: true,
      EX: ALERT_SECONDS,
    });

    if (!first) return;

    await email.SIGN_UP_FAILED(null, {
      step,
      customer: customer || "",
      message: (err && err.message) || String(err),
      type: (err && (err.type || err.code)) || "",
      date: new Date().toISOString(),
    });
  } catch (e) {
    console.error(clfdate(), "Sign up: could not send the alert", e.message);
  }
}

// The counts for the last `hours` hours, this one included, summed
async function totals(hours, now = Date.now()) {
  const multi = client.multi();
  for (let i = 0; i < hours; i++) multi.hGetAll(hourKey(now - i * HOUR));
  const replies = await multi.exec();

  const sum = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
  for (const hour of replies)
    for (const kind of KINDS) sum[kind] += parseInt(hour[kind], 10) || 0;

  return sum;
}

module.exports = {
  tried: () => count("tried"),
  declined: () => count("declined"),
  created: () => count("created"),
  failed,
  totals,
  KINDS,
  ALERTED_KEY,
  hourKey,
};
