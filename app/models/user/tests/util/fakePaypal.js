// A stateful stand-in for the parts of PayPal's subscriptions API that Blot
// calls, served over HTTP on 127.0.0.1 so the real request code runs. It
// holds subscriptions in memory. Each modelled behaviour says where it comes
// from: what we saw in PayPal's sandbox, PayPal's documentation, or an
// assumption the PR's code makes that nobody has checked against PayPal.
//
// Not a spec: the runner loads this file, finds no specs and moves on, and
// CI's planner leaves it out (scripts/tests/ci/plan.js, declaresSpecs).
const http = require("http");

const DAY_MS = 24 * 60 * 60 * 1000;

// PayPal retries a failed payment five days later (PayPal docs, payment
// failure retries)
const RETRY_AFTER_MS = 5 * DAY_MS;

function iso(ms) {
  return new Date(ms).toISOString();
}

function money(value, currency) {
  return { currency_code: currency, value: Number(value).toFixed(2) };
}

function issue(status, name, issueName, description) {
  return {
    status: status,
    body: {
      name: name,
      message: description,
      details: [{ issue: issueName, description: description }],
    },
  };
}

function statusInvalid(sub) {
  return issue(
    422,
    "UNPROCESSABLE_ENTITY",
    "SUBSCRIPTION_STATUS_INVALID",
    "Invalid subscription status for this action: " + sub.status
  );
}

module.exports = function fakePaypal(options) {
  options = options || {};

  const subscriptions = new Map();
  const requestLog = [];
  // Responses already given, by method, path and PayPal-Request-Id
  const replies = new Map();
  let server = null;

  // What GET returns for the subscription. Fields PayPal leaves out by
  // default are added only when requested with ?fields=.
  function view(sub, fields) {
    const billing = {
      outstanding_balance: money(sub.outstanding, sub.currency),
      cycle_executions: [],
      failed_payments_count: sub.failedPayments,
    };

    if (sub.lastPayment)
      billing.last_payment = {
        amount: money(sub.lastPayment.value, sub.currency),
        time: iso(sub.lastPayment.time),
      };

    // Seen in the sandbox, Dec 2026: a SUSPENDED subscription has no
    // next_billing_time; activate brings back the one it had. A cancelled
    // one has none either (PayPal docs).
    if (sub.status === "ACTIVE")
      billing.next_billing_time = iso(sub.nextBilling);

    // Seen in the sandbox, Dec 2026: ?fields=last_failed_payment adds
    // last_failed_payment and leaves the rest of the subscription unchanged.
    // Without it, PayPal leaves last_failed_payment out.
    if (fields.indexOf("last_failed_payment") > -1 && sub.lastFailed)
      billing.last_failed_payment = {
        amount: money(sub.lastFailed.value, sub.currency),
        time: iso(sub.lastFailed.time),
        reason_code: sub.lastFailed.reason,
        next_payment_retry_time: iso(sub.lastFailed.time + RETRY_AFTER_MS),
      };

    return {
      id: sub.id,
      plan_id: sub.planID,
      status: sub.status,
      status_update_time: iso(sub.statusUpdated),
      start_time: iso(sub.created),
      create_time: iso(sub.created),
      quantity: "1",
      billing_info: billing,
    };
  }

  function setStatus(sub, status) {
    sub.status = status;
    sub.statusUpdated = Date.now();
  }

  // Takes the money of a capture PayPal has finished processing
  function complete(sub, transaction) {
    transaction.status = "COMPLETED";
    sub.outstanding = Math.max(0, sub.outstanding - transaction.value);
    sub.lastPayment = { value: transaction.value, time: transaction.time };
    // PayPal docs: failed_payments_count is the number of consecutive
    // payment failures, and resets to 0 after a successful payment
    sub.failedPayments = 0;
  }

  function capture(sub, body) {
    if (!body || body.capture_type !== "OUTSTANDING_BALANCE" || !body.amount)
      return issue(
        400,
        "INVALID_REQUEST",
        "MISSING_REQUIRED_PARAMETER",
        "capture_type and amount are required"
      );

    // Assumed, as models/user/paypalCapture does: PayPal captures the
    // outstanding balance only from a suspended subscription. Not checked
    // in the sandbox.
    if (sub.status !== "SUSPENDED") return statusInvalid(sub);

    // Seen in the sandbox, Dec 2026: a capture with nothing owed is a 422
    // whose issue is ZERO_OUTSTANDING_BALANCE
    if (!(sub.outstanding > 0))
      return issue(
        422,
        "UNPROCESSABLE_ENTITY",
        "ZERO_OUTSTANDING_BALANCE",
        "Subscription has no outstanding balance"
      );

    const value = parseFloat(body.amount.value);

    // PayPal docs: the amount can't be more than the outstanding balance
    if (!(value > 0) || value > sub.outstanding + 1e-9)
      return issue(
        422,
        "UNPROCESSABLE_ENTITY",
        "INVALID_AMOUNT",
        "Amount is more than the outstanding balance"
      );

    // A spec can make PayPal turn the payment down. The issue name is a
    // guess: we have not seen a declined capture in the sandbox.
    if (sub.declineCaptures)
      return issue(
        422,
        "UNPROCESSABLE_ENTITY",
        sub.declineCaptures,
        "The instrument presented was declined"
      );

    const transaction = {
      id: "T-" + sub.id + "-" + (sub.transactions.length + 1),
      value: value,
      time: Date.now(),
      status: "PENDING",
      visible: sub.captureMode !== "queued",
    };

    sub.transactions.push(transaction);
    sub.charges += 1;

    // PayPal docs: capture answers 202 Accepted. "pending" leaves the
    // payment PENDING on the subscription's transactions until settle();
    // "queued" shows nothing at all until then, as while PayPal has yet to
    // process the capture.
    if (sub.captureMode !== "pending" && sub.captureMode !== "queued")
      complete(sub, transaction);

    return {
      status: 202,
      body: {
        id: transaction.id,
        status: transaction.status,
        amount_with_breakdown: {
          gross_amount: money(value, sub.currency),
        },
        time: iso(transaction.time),
      },
    };
  }

  function act(sub, action, body) {
    if (action === "suspend") {
      // PayPal docs: suspend works on an ACTIVE subscription only
      if (sub.status !== "ACTIVE") return statusInvalid(sub);
      setStatus(sub, "SUSPENDED");
      return { status: 204, body: null };
    }

    if (action === "activate") {
      // A spec can make activate fail with a server error a few times
      if (sub.failActivate > 0) {
        sub.failActivate -= 1;
        return issue(
          500,
          "INTERNAL_SERVER_ERROR",
          "INTERNAL_SERVICE_ERROR",
          "An internal service error has occurred"
        );
      }

      // Seen in the sandbox, Dec 2026: activate on an ACTIVE subscription
      // is a 422 SUBSCRIPTION_STATUS_INVALID
      if (sub.status !== "SUSPENDED") return statusInvalid(sub);

      // Seen in the sandbox, Dec 2026: activate brings back the same
      // next_billing_time the subscription had before it was suspended,
      // and charges nothing
      setStatus(sub, "ACTIVE");
      return { status: 204, body: null };
    }

    if (action === "cancel") {
      if (sub.status !== "ACTIVE" && sub.status !== "SUSPENDED")
        return statusInvalid(sub);
      setStatus(sub, "CANCELLED");
      return { status: 204, body: null };
    }

    if (action === "capture") return capture(sub, body);

    return issue(404, "RESOURCE_NOT_FOUND", "INVALID_RESOURCE_ID", action);
  }

  function transactions(sub, query) {
    // PayPal docs: start_time and end_time are required
    if (!query.start_time || !query.end_time)
      return issue(
        400,
        "INVALID_REQUEST",
        "MISSING_REQUIRED_PARAMETER",
        "start_time and end_time are required"
      );

    const from = Date.parse(query.start_time);
    const to = Date.parse(query.end_time);

    return {
      status: 200,
      body: {
        transactions: sub.transactions
          .filter(function (t) {
            return t.visible && t.time >= from && t.time <= to;
          })
          .map(function (t) {
            return {
              id: t.id,
              status: t.status,
              amount_with_breakdown: {
                gross_amount: money(t.value, sub.currency),
              },
              time: iso(t.time),
            };
          }),
      },
    };
  }

  function route(req, parsed, body) {
    const parts = parsed.pathname.split("/").filter(Boolean);

    const expected =
      "Basic " +
      Buffer.from(options.clientID + ":" + options.secret).toString("base64");

    if (req.headers.authorization !== expected)
      return issue(401, "AUTHENTICATION_FAILURE", "INVALID_CLIENT", "No auth");

    // The webhook's signature check
    if (
      req.method === "POST" &&
      parsed.pathname === "/v1/notifications/verify-webhook-signature"
    )
      return {
        status: 200,
        body: {
          verification_status:
            body && body.webhook_id === options.webhookID
              ? "SUCCESS"
              : "FAILURE",
        },
      };

    if (
      parts[0] !== "v1" ||
      parts[1] !== "billing" ||
      parts[2] !== "subscriptions"
    )
      return issue(404, "RESOURCE_NOT_FOUND", "NOT_FOUND", parsed.pathname);

    const sub = subscriptions.get(decodeURIComponent(parts[3] || ""));

    if (!sub)
      return issue(
        404,
        "RESOURCE_NOT_FOUND",
        "INVALID_RESOURCE_ID",
        "Subscription not found"
      );

    const action = parts[4];

    if (req.method === "GET" && !action) {
      const fields = String(parsed.query.fields || "").split(",");
      return { status: 200, body: view(sub, fields) };
    }

    if (req.method === "GET" && action === "transactions")
      return transactions(sub, parsed.query);

    if (req.method === "POST" && action) return act(sub, action, body);

    return issue(405, "METHOD_NOT_SUPPORTED", "METHOD_NOT_SUPPORTED", "");
  }

  function handle(req, res) {
    const chunks = [];

    req.on("data", function (chunk) {
      chunks.push(chunk);
    });

    req.on("end", function () {
      const text = Buffer.concat(chunks).toString("utf8");
      let body = null;

      try {
        body = text ? JSON.parse(text) : null;
      } catch (err) {
        // Not JSON: handled as no body
      }

      const location = new URL(req.url, "http://127.0.0.1");
      const parsed = {
        pathname: location.pathname,
        query: Object.fromEntries(location.searchParams),
      };
      const requestID = req.headers["paypal-request-id"] || null;
      const replayKey =
        requestID && req.method + " " + parsed.pathname + " " + requestID;
      const replayed = Boolean(replayKey && replies.has(replayKey));

      // PayPal docs (idempotency): a POST repeated with the same
      // PayPal-Request-Id gets the first response back and does nothing the
      // second time
      const reply = replayed
        ? replies.get(replayKey)
        : route(req, parsed, body);

      if (replayKey && !replayed) replies.set(replayKey, reply);

      const parts = parsed.pathname.split("/");

      requestLog.push({
        method: req.method,
        path: parsed.pathname,
        query: parsed.query,
        id: parts[4] ? decodeURIComponent(parts[4]) : null,
        action: parts[5] || null,
        body: body,
        requestID: requestID,
        status: reply.status,
        replayed: replayed,
      });

      if (reply.body === null) {
        res.writeHead(reply.status);
        return res.end();
      }

      res.writeHead(reply.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  }

  return {
    // Listens on a free port; resolves to the base URL for config.paypal
    start: function () {
      return new Promise(function (resolve, reject) {
        server = http.createServer(handle);
        server.on("error", reject);
        server.listen(0, "127.0.0.1", function () {
          resolve("http://127.0.0.1:" + server.address().port);
        });
      });
    },

    stop: function () {
      return new Promise(function (resolve) {
        if (!server) return resolve();
        server.close(function () {
          resolve();
        });
      });
    },

    reset: function () {
      subscriptions.clear();
      replies.clear();
      requestLog.length = 0;
    },

    // A subscription last paid at lastPaymentTime that renews every
    // intervalMs, for amount in currency
    create: function (sub) {
      const record = {
        id: sub.id,
        planID: sub.planID,
        status: sub.status || "ACTIVE",
        statusUpdated: sub.lastPaymentTime,
        created: sub.lastPaymentTime,
        currency: sub.currency || "USD",
        amount: sub.amount,
        intervalMs: sub.intervalMs,
        nextBilling: sub.lastPaymentTime + sub.intervalMs,
        lastPayment: { value: sub.amount, time: sub.lastPaymentTime },
        lastFailed: null,
        failedPayments: 0,
        outstanding: 0,
        // PayPal docs: the plan's payment_failure_threshold, after which
        // PayPal suspends the subscription
        threshold: sub.paymentFailureThreshold || 3,
        transactions: [],
        // Payments PayPal actually took, however often it was asked
        charges: 0,
        captureMode: "complete",
        declineCaptures: null,
        failActivate: 0,
      };

      subscriptions.set(record.id, record);
      return record;
    },

    // The subscription's state, to change or inspect directly
    get: function (id) {
      return subscriptions.get(id);
    },

    // What GET with ?fields=last_failed_payment returns
    lookup: function (id) {
      return view(subscriptions.get(id), ["last_failed_payment"]);
    },

    // The renewal due at when fails. PayPal docs: the cycle's amount is
    // added to the outstanding balance, failed_payments_count goes up and
    // the subscription moves on to its next billing cycle; once the count
    // reaches payment_failure_threshold PayPal suspends the subscription.
    failRenewal: function (id, when, reason) {
      const sub = subscriptions.get(id);
      sub.outstanding += sub.amount;
      sub.failedPayments += 1;
      sub.lastFailed = {
        value: sub.amount,
        time: when,
        reason: reason || "PAYMENT_DENIED",
      };
      sub.nextBilling += sub.intervalMs;

      if (sub.failedPayments >= sub.threshold) {
        sub.status = "SUSPENDED";
        sub.statusUpdated = when;
      }
    },

    // A payment PayPal took at when, as for a renewal that went through
    pay: function (id, when) {
      const sub = subscriptions.get(id);
      sub.lastPayment = { value: sub.amount, time: when };
      sub.outstanding = 0;
      sub.failedPayments = 0;
    },

    // PayPal finishes processing the captures it has accepted
    settle: function (id) {
      const sub = subscriptions.get(id);
      sub.transactions.forEach(function (t) {
        if (t.status !== "PENDING") return;
        t.visible = true;
        complete(sub, t);
      });
    },

    // Every request, oldest first: { method, path, query, id, action, body,
    // requestID, status, replayed }
    requests: requestLog,

    // The POSTs made to a subscription, as action names
    actions: function (id) {
      return requestLog
        .filter(function (r) {
          return r.method === "POST" && r.id === id;
        })
        .map(function (r) {
          return r.action;
        });
    },
  };
};
