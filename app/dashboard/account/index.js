const config = require("../../config");
const stripe = require("../../helper/stripe");
const Express = require("express");
const Account = new Express.Router();
const logout = require("./util/logout");
const prettyPrice = require("../../helper/prettyPrice");
const { LRUCache } = require("lru-cache");
const Email = require("../../helper/email");
const { errorHandler } = require("../util/message");
const paymentHistory = require("./util/paymentHistory");
const deletionDates = require("../../models/user/deletionDates");
const User = require("../../models/user");
const plans = require("../../models/plans");

const BREADCRUMBS = {
  "pay-subscription": "Subscription overdue",
  "two-factor": "Two-factor authentication",
  enable: "Turn on",
  disable: "Turn off",
  "backup-codes": "New backup codes",
};

Account.use(function (req, res, next) {
  res.locals.breadcrumbs.add("Account", "/sites/account");
  res.locals.account = true;
  next();
});

// A Stripe round trip takes ~200ms. The account page shows a credit from a
// cache; the subscription pages always ask Stripe, and refresh the cache.
const balances = new LRUCache({ max: 1000, ttl: 10 * 60 * 1000 });

// The customer's balance is in their currency, set by their first
// subscription
function describeBalance({ balance, currency }) {
  if (balance < 0)
    return { credit: true, amount: prettyPrice(Math.abs(balance), currency) };
  if (balance > 0)
    return { debit: true, amount: prettyPrice(balance, currency) };
}

// What a credit leaves of the next Stripe bill: Stripe takes it off the
// invoice, and keeps what is left for later ones. Undefined when there is no
// credit, or it is unknown what the bill will be.
function describeCredit(user, customer) {
  if (!customer || !(customer.balance < 0) || user.usesPaypal) return;

  const plan = plans.fromSubscription(user.subscription);
  if (!plan || plan.currency !== customer.currency) return;

  const credit = -customer.balance;
  const bill = plan.amount * user.subscription.quantity;
  const left = credit - bill;

  return {
    amount: prettyPrice(credit, customer.currency),
    covers: left >= 0,
    toPay: prettyPrice(Math.max(-left, 0), customer.currency),
    left: left > 0 && prettyPrice(left, customer.currency),
  };
}

function loadSubscriptionBalance({ cached } = {}) {
  return async function (req, res, next) {
    const customerID = req.user.subscription && req.user.subscription.customer;
    if (!customerID) return next();

    if (cached && balances.has(customerID)) {
      res.locals.balance = describeBalance(balances.get(customerID));
      return next();
    }

    let customer;

    try {
      customer = await stripe.client().customers.retrieve(customerID);
    } catch (err) {
      // If we're offline or Stripe is down don't take the settings
      // page
      if (err && err.type === "StripeConnectionError") return next();

      return next(err);
    }

    const balance = { balance: customer.balance, currency: customer.currency };
    balances.set(customerID, balance);
    res.locals.balance = describeBalance(balance);
    next();
  };
}

// Only the pages that show the balance ask Stripe for it, not every
// subscription subpage (payment methods, cancel, ...)
Account.get(
  ["/subscription", "/subscription/billing-interval", "/pay-subscription"],
  loadSubscriptionBalance()
);

Account.route("/").get(
  loadSubscriptionBalance({ cached: true }),
  async function (req, res, next) {
    try {
      res.locals.title = "Account";
      res.locals.isAccountView = true;
      res.render("dashboard/account/index", {
        monthly: req.user.isMonthly,
        billCredit: describeCredit(
          req.user,
          balances.get(req.user.subscription && req.user.subscription.customer)
        ),
        hasPaymentHistory: paymentHistory.hasPaymentHistory(req.user),
        totpEnabled: await User.totp.isEnabled(req.user.uid),
      });
    } catch (err) {
      next(err);
    }
  }
);

Account.use("/:section", function (req, res, next) {
  let uppercaseName = req.params.section;

  if (BREADCRUMBS[req.params.section]) {
    uppercaseName = BREADCRUMBS[req.params.section];
  } else {
    uppercaseName = uppercaseName[0].toUpperCase() + uppercaseName.slice(1);
    uppercaseName = uppercaseName.split("-").join(" ");
  }

  res.locals.breadcrumbs.add(uppercaseName, req.params.section);
  next();
});

Account.use("/:section/:subsection", function (req, res, next) {
  let uppercaseName = req.params.subsection;

  if (BREADCRUMBS[req.params.subsection]) {
    uppercaseName = BREADCRUMBS[req.params.subsection];
  } else {
    uppercaseName = uppercaseName[0].toUpperCase() + uppercaseName.slice(1);
    uppercaseName = uppercaseName.split("-").join(" ");
  }

  res.locals.breadcrumbs.add(uppercaseName, req.params.subsection);
  next();
});

// Every site's export, one link each. A closed account lands here: it can
// restart, export or delete until Blot deletes it (dashboard/util/load-user)
Account.get(
  "/export",
  require("../util/load-blogs").basic,
  async function (req, res, next) {
    // Once warned, the account is deleted on the date the warning gave
    if (res.locals.closedAccount) {
      try {
        const dates = await deletionDates.cancelledFor(req.user);
        if (dates) req.user.pretty.deletion = dates.deletion;
      } catch (err) {
        return next(err);
      }
    }

    res.render("dashboard/account/export", {
      title: res.locals.closedAccount
        ? "Your account is closed"
        : "Export your sites",
    });
  }
);

Account.use("/password", require("./password"));
Account.use("/two-factor", require("./two-factor"));
Account.use("/email", require("./email"));
Account.use("/create-site", require("./create-site"));
Account.use("/transfer", require("./transfer"));
Account.use("/subscription", require("./subscription"));
Account.use("/pay-subscription", require("./pay-subscription"));
Account.use("/payments", require("./payments"));

const { updateSubscription } = require("../webhooks/paypal_webhook");

Account.get("/delete-blog-paypal", function (req, res) {
  res.locals.paypal_client_id = config.paypal.client_id;
  // PayPal's script must load in the currency of the plan it revises
  // (as create-site.js does for adding a site)
  res.locals.paypal_currency = (
    (plans.fromPaypal(req.user.paypal && req.user.paypal.plan_id) || {})
      .currency || "usd"
  ).toUpperCase();
  res.locals.new_quantity = req.user.blogs.length;
  res.render("dashboard/account/delete-blog-paypal");
});

Account.get("/delete-blog-paypal/update", async (req, res, next) => {
  try {
    // fetch the latest subscription from PayPal
    if (!req.user.paypal.id) return next();

    await updateSubscription(req.user.paypal.id);
    Email.SUBSCRIPTION_DECREASE(req.user.uid);

    res.message("/sites", "Reduced your PayPal subscription");
  } catch (err) {
    next(err);
  }
});

Account.post("/log-out", logout, function (req, res) {
  res.redirect("/log-in?out=true");
});

Account.use(function (err, req, res, next) {
  if (req.method === "GET") {
    console.log(err, err.trace);
    require("../util/render-error")(err, req, res);
  } else if (req.method === "POST") {
    return errorHandler(err, req, res, next);
  } else {
    next(err);
  }
});

// require("./pay-subscription")(server);

module.exports = Account;
