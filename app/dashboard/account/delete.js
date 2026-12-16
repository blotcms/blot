const Express = require("express");
const Delete = new Express.Router();
const User = require("../../models/user");
const Email = require("../../helper/email");
const checkPassword = require("./util/checkPassword");
const passwordLimit = require("./util/passwordLimit");
const logout = require("./util/logout");

const Blog = require("../../models/blog");
const config = require("../../config");
const prettyPrice = require("../../helper/prettyPrice");

const stripe = require("../../helper/stripe");

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

function getStripeClient() {
  return stripe.client();
}

Delete.route("/")

  .get(function (req, res) {
    res.render("dashboard/account/delete", {
      title: "Delete your account",
      breadcrumb: "Delete",
    });
  })

  .post(
    passwordLimit,
    checkPassword,
    middleware(issueDeletionRefund),
    middleware(deleteSubscription),
    middleware(clearRemovalBilling),
    middleware(deleteBlogs),
    middleware(deleteUser),
    middleware(emailUser),
    logout,
    function (req, res) {
      res.redirect("/sites/deleted");
    }
  );

// Each step below is an async function of req, shared with the scheduler's
// account removal (models/user/removal.js) and scripts/user/delete.js. The
// route runs it as middleware, passing its error to next.
function middleware(step) {
  return async function (req, res, next) {
    try {
      await step(req);
    } catch (err) {
      return next(err);
    }

    next();
  };
}

// The whole subscription is cancelled now, so a reduction a site deletion left
// to the scheduler must not be tried on it. Only after the cancellation: if it
// fails or a deploy cuts the request short, the reduction is still owed. Until
// this runs the scheduler skips the cancelled subscription anyway.
async function clearRemovalBilling(req) {
  await require("../../models/blog/removalBilling").clearForUser(req.user.uid);
}

async function emailUser(req) {
  // The pricing page and the terms promise a refund in the first 30 days, so
  // a refund that failed, wholly or for some invoices, must reach a person.
  // Not awaited: the account is gone either way, and a failed send is logged.
  if (req.refund && (req.refund.error || req.refund.failedInvoices?.length)) {
    Email.REFUND_FAILED(
      "",
      Object.assign({}, req.user, { refund: req.refund })
    );
  }

  if (req.refund?.issued) {
    await Email.DELETED_FIRST_PERIOD(
      "",
      Object.assign({}, req.user, { refund: req.refund })
    );
  } else {
    await Email.DELETED("", req.user);
  }
}

// One blog at a time: the daily job removes accounts unattended, and a removal
// scans the keyspace. A blog which fails doesn't stop the others; the first
// error is thrown once they have all been tried, as before.
async function deleteBlogs(req) {
  let firstError = null;

  for (const blogID of req.user.blogs || []) {
    try {
      await Blog.remove(blogID);
    } catch (err) {
      if (
        err &&
        (err.message === "No blog" || err.message === "Invalid blog id")
      ) {
        console.warn("Blog cleanup anomaly; continuing account deletion", {
          uid: req.user && req.user.uid,
          blogID,
          reason: err.message,
        });
        continue;
      }

      if (!firstError) firstError = err;
    }
  }

  if (firstError) throw firstError;
}

async function deleteUser(req) {
  await User.remove(req.user.uid);
}

async function deleteSubscription(req) {
  try {
    await ensureIssueDeletionRefund(req);

    if (req.user.paypal?.id) {
      const cancellablePaypalStatuses = ["ACTIVE", "SUSPENDED"];
      const paypalStatus = String(req.user.paypal?.status || "").toUpperCase();

      if (cancellablePaypalStatuses.includes(paypalStatus)) {
        const response = await fetch(
          `${config.paypal.api_base}/v1/billing/subscriptions/${req.user.paypal.id}/cancel`,
          {
            method: "POST",
            headers: {
              Authorization: buildPaypalAuthHeader(),
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              reason: "Customer deleted account",
            }),
          }
        );

        if (response.status === 422) {
          // PayPal refuses to cancel a subscription that is already
          // cancelled or expired, which happens when the webhook that would
          // have told us was missed. Nothing is left to cancel.
          const body = await response.json().catch(() => null);

          if (body?.details?.[0]?.issue !== "SUBSCRIPTION_STATUS_INVALID") {
            throw await paypalError(response, "PayPal API error", body);
          }

          console.log("PayPal subscription was already cancelled");
        } else if (response.status !== 204) {
          throw await paypalError(response, "PayPal API error");
        } else {
          console.log("PayPal subscription canceled");
        }
      } else {
        console.log(
          `Skipping PayPal cancellation: subscription is already non-cancellable (status: ${paypalStatus || "MISSING"})`
        );
      }
    }

    // Both, not one or the other: an account that moved from PayPal to Stripe
    // (or back) can still have a live subscription with the other provider
    if (req.user.subscription?.customer) {
      const client = getStripeClient();

      if (!client?.customers?.del) {
        throw new Error("Stripe client unavailable");
      }

      let deleted;

      try {
        deleted = await client.customers.del(req.user.subscription.customer);
      } catch (error) {
        if (isStripeCustomerMissingError(error)) {
          console.warn(
            "Stripe customer already missing; continuing account deletion",
            {
              customer: req.user.subscription.customer,
              code: error.code,
              type: error.type,
              statusCode: error.statusCode,
            }
          );
          deleted = { deleted: true };
        } else {
          throw error;
        }
      }

      if (!deleted || deleted.deleted !== true) {
        throw new Error("Stripe customer not deleted");
      }

      console.log("Stripe customer deleted");
    }
  } catch (error) {
    console.error("Error in deleting subscription:", error);
    throw error;
  }
}

// Never rejects: a failed refund is recorded on req.refund, and emailUser
// tells the admin
async function issueDeletionRefund(req) {
  try {
    await ensureIssueDeletionRefund(req);
  } catch (error) {
    console.error("Error issuing deletion refund:", error);
    recordRefundError(req, undefined, error);
  }
}

async function ensureIssueDeletionRefund(req) {
  if (!req?.user) return;

  if (req.issueDeletionRefundHandled) return;

  req.issueDeletionRefundHandled = true;

  try {
    const now = Date.now();

    const stripeCreatedMs = toMs(req.user.subscription?.created);
    const paypalStartMs = toMs(req.user.paypal?.start_time);

    const stripeEligible = Boolean(
      req.user.subscription?.customer &&
      stripeCreatedMs &&
      now - stripeCreatedMs <= THIRTY_DAYS_MS
    );

    const paypalEligible = Boolean(
      req.user.paypal?.id &&
      paypalStartMs &&
      now - paypalStartMs <= THIRTY_DAYS_MS
    );

    if (!stripeEligible && !paypalEligible) return;

    if (stripeEligible) {
      try {
        const issued = await issueStripeRefund(req, now);
        if (issued) return;
      } catch (error) {
        console.error("Stripe refund failed:", error);
        recordRefundError(req, "stripe", error);
      }
    }

    if (paypalEligible) {
      try {
        await issuePaypalRefund(req, now, paypalStartMs);
      } catch (error) {
        console.error("PayPal refund failed:", error);
        recordRefundError(req, "paypal", error);
      }
    }
  } catch (error) {
    console.error("Unexpected refund error:", error);
    recordRefundError(req, undefined, error);
  }
}

async function issueStripeRefund(req, now) {
  const client = getStripeClient();

  if (!client?.invoices?.list || !client?.refunds?.create) {
    throw new Error("Stripe client unavailable");
  }

  const invoicesResponse = await client.invoices.list({
    customer: req.user.subscription.customer,
    limit: 100,
    expand: ["data.payments"],
  });

  const eligibleInvoices = (invoicesResponse?.data || [])
    .filter(
      (invoice) =>
        invoice &&
        !stripe.invoiceUnpaid(invoice) &&
        stripe.invoiceRefundTarget(invoice)
    )
    .map((invoice) => ({ invoice, createdMs: toMs(invoice.created) }))
    .filter(
      ({ createdMs }) =>
        typeof createdMs === "number" && now - createdMs <= THIRTY_DAYS_MS
    );

  if (!eligibleInvoices.length) return false;

  // Every payment in the first month is refunded, newest first: the sign-up
  // and any site added since, which is charged on its own invoice
  // (create-site.js). The record names the newest and adds up the amounts.
  eligibleInvoices.sort((a, b) => b.createdMs - a.createdMs);

  let first = null;
  let amount = 0;
  const refunds = [];
  const invoices = [];
  const failedInvoices = [];

  for (const { invoice } of eligibleInvoices) {
    const target = stripe.invoiceRefundTarget(invoice);

    let refund;

    try {
      refund = await client.refunds.create({
        ...target,
        reason: "requested_by_customer",
      });
    } catch (error) {
      // Once one is refunded, the rest are logged and the email still goes
      if (!first) throw error;
      console.error("Stripe refund failed:", invoice.id, error);
      failedInvoices.push(invoice.id);
      continue;
    }

    if (!refund) continue;

    if (!first) first = { invoice, target, refund };
    amount += refund.amount || 0;
    refunds.push(refund.id);
    invoices.push(invoice.id);
  }

  if (!first) return false;

  const currency = first.refund.currency
    ? first.refund.currency.toUpperCase()
    : undefined;

  req.refund = {
    issued: true,
    provider: "stripe",
    providerPretty: "Stripe",
    id: first.refund.id,
    invoice: first.invoice.id,
    ...first.target,
    refunds,
    invoices,
    failedInvoices,
    amount,
    currency,
    amountPretty: formatAmount(amount, currency),
  };

  return true;
}

async function issuePaypalRefund(req, now, startMs) {
  if (!config.paypal?.client_id || !config.paypal?.secret) {
    throw new Error("PayPal credentials unavailable");
  }

  const authHeader = buildPaypalAuthHeader();
  const startTime = new Date(startMs).toISOString();
  const endTime = new Date(now).toISOString();
  const transactionsUrl =
    `${config.paypal.api_base}/v1/billing/subscriptions/${req.user.paypal.id}/transactions` +
    `?start_time=${encodeURIComponent(startTime)}&end_time=${encodeURIComponent(endTime)}`;

  const transactionsResponse = await fetch(transactionsUrl, {
    headers: { Authorization: authHeader },
  });

  if (!transactionsResponse.ok) {
    throw await paypalError(transactionsResponse, "PayPal API error");
  }

  const transactions = await transactionsResponse.json();
  const capture = selectMostRecentCapture(transactions?.transactions || []);

  if (!capture) return false;

  const captureId =
    capture.capture_id ||
    capture.id ||
    capture.transaction_id ||
    capture.resource_id;

  if (!captureId) return false;

  const refundResponse = await fetch(
    `${config.paypal.api_base}/v2/payments/captures/${captureId}/refund`,
    {
      method: "POST",
      headers: {
        Authorization: authHeader,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    }
  );

  if (!refundResponse.ok) {
    throw await paypalError(refundResponse, "PayPal refund error");
  }

  const refund = await refundResponse.json();

  const amountInfo =
    refund.amount ||
    refund.seller_payable_breakdown?.gross_amount ||
    refund.seller_payable_breakdown?.net_amount ||
    capture.amount_with_breakdown?.gross_amount ||
    capture.amount;

  const rawCurrency =
    amountInfo?.currency_code ||
    amountInfo?.currency ||
    req.user.paypal?.currency;
  const currency = rawCurrency ? rawCurrency.toUpperCase() : undefined;
  const amountValue =
    amountInfo?.value ??
    amountInfo?.total ??
    amountInfo?.amount ??
    amountInfo?.gross;

  const amountCents = toCents(amountValue, currency);

  req.refund = {
    issued: true,
    provider: "paypal",
    providerPretty: "PayPal",
    id: refund.id,
    capture: captureId,
    amount: amountCents ?? amountValue,
    currency,
    amountPretty:
      formatAmount(amountCents, currency) ||
      (amountValue && currency ? `${amountValue} ${currency}` : undefined),
  };

  return true;
}

function selectMostRecentCapture(transactions) {
  return transactions
    .filter((transaction) => {
      if (!transaction) return false;

      const status = transaction.status || transaction.transaction_status;
      return typeof status === "string" && status.toUpperCase() === "COMPLETED";
    })
    .reduce((latest, transaction) => {
      const transactionTime = toMs(
        transaction.time || transaction.transaction_time
      );
      const latestTime = toMs(latest?.time || latest?.transaction_time) || 0;

      if (!latest) return transaction;

      return (transactionTime || 0) >= latestTime ? transaction : latest;
    }, null);
}

function formatAmount(amount, currency) {
  const upperCurrency = currency ? currency.toUpperCase() : currency;

  if (typeof amount === "number" && Number.isFinite(amount)) {
    try {
      return prettyPrice(amount, upperCurrency);
    } catch (err) {
      // A currency code Intl doesn't know
      const value = (amount / 100).toFixed(2);
      return `${value} ${upperCurrency}`.trim();
    }
  }

  if (typeof amount === "string" && amount !== "") {
    const numeric = Number(amount);

    if (Number.isFinite(numeric)) {
      return formatAmount(toCents(numeric, upperCurrency), upperCurrency);
    }

    return upperCurrency ? `${amount} ${upperCurrency}` : amount;
  }

  return undefined;
}

function toMs(timestamp) {
  if (!timestamp) return null;

  if (timestamp instanceof Date) return timestamp.getTime();

  if (typeof timestamp === "number") {
    if (!Number.isFinite(timestamp)) return null;

    return timestamp < 1e12 ? timestamp * 1000 : timestamp;
  }

  if (typeof timestamp === "string") {
    const parsed = Date.parse(timestamp);

    return Number.isNaN(parsed) ? null : parsed;
  }

  return null;
}

// PayPal gives amounts in major units ("6.00", or "1100" for yen): this is
// the same amount in the currency's minor units, as Stripe counts them
function toCents(value, currency) {
  const factor = Math.pow(10, prettyPrice.decimals(currency));

  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.round(value * factor);
  }

  if (typeof value === "string" && value !== "") {
    const numeric = Number(value);

    return Number.isFinite(numeric) ? Math.round(numeric * factor) : null;
  }

  return null;
}

function buildPaypalAuthHeader() {
  return `Basic ${Buffer.from(
    `${config.paypal.client_id}:${config.paypal.secret}`
  ).toString("base64")}`;
}

async function paypalError(response, prefix, bodyOverride, textOverride) {
  let message = `${prefix}: ${response.status}`;
  let body = bodyOverride;
  let text = textOverride;

  if (!body) {
    try {
      body = await response.json();
    } catch (_) {}
  }

  if (!text && body) {
    try {
      text = JSON.stringify(body);
    } catch (_) {}
  }

  if (!text) {
    try {
      text = await response.text();
    } catch (_) {}
  }

  if (body?.message) {
    message = `${prefix}: ${body.message}`;
  } else if (body?.name || body?.details) {
    message = `${prefix}: ${body.name || ""} ${
      Array.isArray(body?.details)
        ? body.details
            .map((detail) => detail.issue || detail.description)
            .filter(Boolean)
            .join(", ")
        : ""
    }`.trim();
  } else if (text) {
    message = `${prefix}: ${text}`;
  }

  const error = new Error(message);

  if (body?.name && !error.code) {
    error.code = body.name;
  }

  if (Array.isArray(body?.details) && !error.details) {
    error.details = body.details;
  }

  return error;
}

function getProviderPretty(provider) {
  if (provider === "stripe") return "Stripe";
  if (provider === "paypal") return "PayPal";
  return provider;
}

function recordRefundError(req, provider, error, extra) {
  if (!req) return;

  if (req.refund?.issued) return;

  const message = normalizeErrorMessage(error);
  const base = req.refund && !req.refund.issued ? req.refund : {};
  const updates = Object.assign({ issued: false, skipped: true }, extra || {});

  if (message && updates.error === undefined) {
    updates.error = message;
  }

  if (provider && !updates.provider) {
    updates.provider = provider;
  }

  if (provider && !updates.providerPretty) {
    updates.providerPretty = getProviderPretty(provider);
  }

  req.refund = Object.assign({}, base, updates);
}

function normalizeErrorMessage(error) {
  if (!error) return undefined;
  if (typeof error === "string") return error;
  if (error && typeof error.message === "string") return error.message;
  try {
    return JSON.stringify(error);
  } catch (_) {
    return String(error);
  }
}

function isStripeCustomerMissingError(error) {
  if (!error) return false;

  return (
    error.type === "StripeInvalidRequestError" &&
    error.code === "resource_missing" &&
    (error.statusCode === undefined || error.statusCode === 404)
  );
}

// We expose these methods for our scripts
// Hopefully this does not clobber anything in
// the exposed Express application?

if (Delete.exports !== undefined)
  throw new Error(
    "Delete.exports is defined (typeof=" +
      typeof Delete.exports +
      ") Would clobber Delete.exports"
  );

Delete.exports = {
  blogs: deleteBlogs,
  user: deleteUser,
  subscription: deleteSubscription,
  clearRemovalBilling: clearRemovalBilling,
  refund: issueDeletionRefund,
  email: emailUser,
  ensureRefund: ensureIssueDeletionRefund,
};

// For specs, which can also use helper/stripe's _set directly
Delete._setStripeClient = function (client) {
  stripe._set({ client: client });
};

Delete._resetStripeClient = function () {
  stripe._set({ client: null });
};

module.exports = Delete;
