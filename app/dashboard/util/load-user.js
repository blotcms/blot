const plans = require("../../models/plans");
const User = require("../../models/user");
const closedAccount = require("./closed-account");

const PAY = "/sites/account/pay-subscription";
const DELETE = "/sites/account/subscription/delete";
const LOGOUT = "/sites/account/log-out";
const PASSWORD_SET = "/sites/account/password/set";

module.exports = async function (req, res, next) {
  try {
    if (!req.session || !req.session.uid) return next();

    const uid = req.session.uid;

    // A session which signed in before a password change or the like ended
    // the account's sessions is signed out (models/user/sessions)
    const [user, ended] = await Promise.all([
      User.getById(uid),
      User.sessionEnded(req.session),
    ]);

    if (!user || ended) {
      req.user = null;
      req.session.uid = null;
      // To the log-in page, as for a request without a session
      return next(new Error("NOUSER"));
    }

    // Read the persisted flag before extend() overwrites it with a
    // forward-looking prediction of whether Stripe/PayPal state means the
    // account *should* be disabled - we only want to let someone through
    // here if they're actually disabled right now.
    const isDisabled = user.isDisabled;
    const isClosed = closedAccount.isClosed(user);

    User.extend(user);

    // A subscription an admin has paused (scripts/user/pause-account.js)
    // is deliberately kept disabled without billing, even if its Stripe
    // status still reads past_due/unpaid - don't treat that as payable.
    const canPayToReactivate =
      user.needsToPay &&
      !(user.subscription && user.subscription.pause_collection);

    // A disabled account can still log in and pay if that's why it was
    // disabled - completing payment re-enables it automatically via the
    // subscription webhook. One closed because its subscription was
    // cancelled can still restart, export its sites or delete itself until
    // Blot deletes it. Any other disabled account (a paused subscription,
    // or one an admin disabled directly) still gets sent away.
    const closed = Boolean(isDisabled && !canPayToReactivate && isClosed);

    if (isDisabled && !canPayToReactivate && !closed) {
      return res.redirect("/sites/disabled");
    }

    if (closed && !closedAccount.allows(req)) {
      return res.redirect(closedAccount.PAGE);
    }

    // Lets append the user and
    // set the partials to 'logged in mode'
    req.user = user;
    res.locals.user = user;
    res.locals.closedAccount = closed;

    if (
      user.needsToPay &&
      req.originalUrl !== PAY &&
      req.originalUrl !== DELETE &&
      req.originalUrl !== LOGOUT &&
      req.originalUrl !== PASSWORD_SET &&
      !closedAccount.isExport(req)
    ) {
      return res.redirect(PAY);
    }

    // A site's price in the subscription's own currency, never the USD
    // amount a multi-currency Price carries
    const plan = user.usesPaypal
      ? plans.fromPaypal(user.paypal.plan_id)
      : user.subscription && plans.fromSubscription(user.subscription);

    if (plan) {
      res.locals.price = plans.format(plan.amount, plan.currency);
      res.locals.interval = plan.interval;
    }
  } catch (err) {
    return next(err);
  }

  next();
};
