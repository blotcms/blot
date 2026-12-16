const client = require("../client");
const paypalAPI = require("../../helper/paypal");
const subscriptionLifecycle = require("./subscriptionLifecycle");
const key = require("./key");

const DAY_MS = 24 * 60 * 60 * 1000;

// Longer than the slowest payment: helper/paypal gives each call 15
// seconds, and a payment makes at most a dozen calls. Released when the
// payment finishes; the expiry only frees a lock left by a crash.
const LOCK_SECONDS = 5 * 60;

// Longer than an overdue account takes to reach deletion, so a capture
// Blot made is never mistaken for a suspension by hand while it matters
const MARKER_SECONDS = 90 * 24 * 60 * 60;

const ATTEMPT_SECONDS = 90 * 24 * 60 * 60;

// Reactivating after a capture is tried this many times, this far apart
const ACTIVATE_TRIES = 3;

function wait(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

async function call(method, id, action, body, headers) {
  const response = await paypalAPI.request(
    method,
    paypalAPI.subscriptionPath(id, action),
    body,
    headers
  );

  if (response.status < 200 || response.status >= 300) {
    const err = new Error(
      "PayPal " + (action || "lookup") + " failed: " + response.status
    );
    err.status = response.status;
    err.details = response.body;
    throw err;
  }

  return response.body;
}

// Whether PayPal shows a payment on the subscription still pending since
// sinceMs: one Blot or PayPal started that may yet go through, so taking
// the balance again could charge the customer twice
async function paymentPending(id, sinceMs, now) {
  const query =
    "?start_time=" +
    encodeURIComponent(new Date(sinceMs).toISOString()) +
    "&end_time=" +
    encodeURIComponent(new Date(now).toISOString());

  const body = await call("GET", id, "transactions" + query);
  const transactions = (body && body.transactions) || [];

  return transactions.some(function (transaction) {
    return String(transaction.status).toUpperCase() === "PENDING";
  });
}

// Whether Blot captured this subscription's outstanding balance and PayPal
// would not reactivate it. Suspended with nothing owed, it would otherwise
// look suspended by hand, and the account would close.
async function awaitingActivation(uid, subscriptionID) {
  if (!uid || !subscriptionID) return false;

  return Boolean(
    await client.exists(
      key.paypalCapturedAwaitingActivation(uid, subscriptionID)
    )
  );
}

// PayPal shows the subscription ACTIVE again
async function activated(uid, subscriptionID) {
  await client.del(key.paypalCapturedAwaitingActivation(uid, subscriptionID));
}

// Reactivates the subscription, a few times if PayPal fails. Resolves to
// whether it is ACTIVE. PayPal may already have reactivated it by itself
// after the capture, which makes activate fail, so each failure looks.
async function activate(id, reason) {
  let lastErr = null;

  for (let i = 0; i < module.exports.ACTIVATE_TRIES; i++) {
    if (i > 0) await wait(module.exports.ACTIVATE_DELAY_MS * i);

    try {
      await call("POST", id, "activate", { reason: reason });
      return true;
    } catch (err) {
      lastErr = err;
      console.error("PayPal activate failed", id, err, err.details);
    }

    try {
      const live = await call("GET", id);
      if (String(live.status).toUpperCase() === "ACTIVE") return true;
    } catch (err) {
      console.error("Could not look up PayPal subscription", id, err);
    }
  }

  if (lastErr) console.error("PayPal activate gave up", id, lastErr);
  return false;
}

// Takes the outstanding balance of an overdue PayPal subscription from the
// customer's PayPal account: PayPal captures one only from a suspended
// subscription, so an ACTIVE one still being retried is suspended first,
// then reactivated. One payment at a time per account, under a lock.
// Resolves to { outcome } where outcome is one of:
//
//   paid       captured and reactivated
//   current    PayPal shows nothing missed
//   no-balance PayPal shows nothing to capture yet
//   busy       another payment for this account is in progress
//   pending    PayPal shows a payment still pending
//   declined   PayPal would not take the payment
//   unconfirmed the capture timed out or PayPal failed: it may have been
//              taken, and paying again reuses its request id
//   stuck      captured, but PayPal would not reactivate the subscription:
//              marked (awaitingActivation) and the admin emailed
//
// Rejects when PayPal can't be reached before anything was taken.
async function pay(user, now) {
  now = now || Date.now();

  const id = user.paypal.id;
  const lock = key.paypalPaymentLock(user.uid);

  if (!(await client.set(lock, String(now), { NX: true, EX: LOCK_SECONDS })))
    return { outcome: "busy" };

  try {
    return await payLocked(user, id, now);
  } finally {
    // The lock outlives any payment (LOCK_SECONDS), so it is still this one
    await client.del(lock);
  }
}

async function payLocked(user, id, now) {
  const paypal = await call("GET", id);
  const startedAt = subscriptionLifecycle.paypalOverdueStartedAtMs(paypal);

  if (!startedAt) return { outcome: "current" };

  const balance = (paypal.billing_info || {}).outstanding_balance;

  if (!balance || !(parseFloat(balance.value) > 0))
    return { outcome: "no-balance" };

  // From a month before the missed payment, which covers PayPal's retries
  // and any capture from an earlier visit
  if (await paymentPending(id, Math.min(startedAt, now) - 30 * DAY_MS, now))
    return { outcome: "pending" };

  // The same missed payment keys the same PayPal-Request-Id, so a capture
  // repeated after a timeout or a double submit is one payment. Each one
  // PayPal turned down bumps the attempt, so the customer can try again
  // after fixing their payment method.
  const paypalOverdue = require("./paypalOverdue");
  const episode = await paypalOverdue.episodeStart(
    user.uid,
    {
      subscriptionID: id,
      startedAt: startedAt,
      paidAt: paypalOverdue.lastPaidAt(paypal),
    },
    false
  );
  const attemptKey = key.paypalCaptureAttempt(user.uid, id, episode);
  const attempt = parseInt(await client.get(attemptKey), 10) || 0;
  const requestID = ["blot-capture", id, episode, attempt].join("-");

  let suspendedHere = false;
  let captured = false;
  let capturing = false;
  let unconfirmed = false;

  try {
    if (String(paypal.status).toUpperCase() === "ACTIVE") {
      await call("POST", id, "suspend", {
        reason: "Collecting the outstanding balance",
      });
      suspendedHere = true;
    }

    capturing = true;
    await call(
      "POST",
      id,
      "capture",
      {
        note: "Outstanding balance for Blot",
        capture_type: "OUTSTANDING_BALANCE",
        amount: { value: balance.value, currency_code: balance.currency_code },
      },
      { "PayPal-Request-Id": requestID }
    );

    captured = true;
  } catch (err) {
    console.error("PayPal capture failed", id, err, err.details);

    // PayPal answered no; a timeout or a server error may still have taken
    // the payment, and must reuse the same request id
    if (err.status >= 400 && err.status < 500)
      await client.set(attemptKey, String(attempt + 1), {
        EX: ATTEMPT_SECONDS,
      });
    else if (capturing) unconfirmed = true;
  }

  // Reactivated once paid, or put back as it was if Blot suspended it and
  // the payment failed, so PayPal carries on retrying. A subscription PayPal
  // itself suspended stays suspended until it is paid.
  if (!captured && !suspendedHere)
    return { outcome: unconfirmed ? "unconfirmed" : "declined" };

  const active = await activate(
    id,
    captured
      ? "Outstanding balance paid"
      : "Payment failed, PayPal carries on retrying"
  );

  if (active)
    return {
      outcome: captured ? "paid" : unconfirmed ? "unconfirmed" : "declined",
    };

  if (captured)
    await client.set(
      key.paypalCapturedAwaitingActivation(user.uid, id),
      String(now),
      { EX: MARKER_SECONDS }
    );

  try {
    await require("../../helper/email").PAYPAL_ACTIVATION_FAILED(user.uid, {
      subscriptionID: id,
      captured: captured,
    });
  } catch (err) {
    console.error("Could not email the admin about", id, err);
  }

  return {
    outcome: captured ? "stuck" : unconfirmed ? "unconfirmed" : "declined",
  };
}

module.exports = {
  activated: activated,
  awaitingActivation: awaitingActivation,
  pay: pay,
  paymentPending: paymentPending,
  ACTIVATE_TRIES: ACTIVATE_TRIES,
  ACTIVATE_DELAY_MS: 2000,
};
