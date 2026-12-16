const User = require("../../models/user");
const completeLogin = require("./completeLogin");
const pendingTotp = require("./pendingTotp");
const closedAccount = require("../util/closed-account");
const LogInError = require("./logInError");
const { isRedisUnavailableError } = require("../../helper/redisUnavailable");

// The purpose of this function is to check to see if the
// user has requested the log in page with a one-time access
// token. If so, validate it, then redirect the user to the
// appropriate page: the dashboard homepage or somewhere specified
// in the query 'then'.
module.exports = async function checkToken(req, res, next) {
  try {
    let then;

    // There is no token,  then proceed to the next middleware.
    if (!req.query || !req.query.token) return next();

    const token = req.query.token;

    // I had previously introduced a bug caused by the fact
    // decodeURIComponent(undefined) === 'undefined'
    // First check that there is 'then' query before attempting to decode
    // We check 'amp;then' because I click links in my terminal which
    // does something (or doesn't do something) to ampersands.
    if (req.query.then || req.query["amp;then"])
      then = decodeURIComponent(req.query.then || req.query["amp;then"]);

    // First we make sure that the access token passed is valid.
    let uid;
    try {
      uid = await User.checkAccessToken(token);
    } catch (err) {
      // An outage is not a bad token, let it reach the 503 handler
      if (isRedisUnavailableError(err)) return next(err);
      return next(new LogInError("BADTOKEN"));
    }

    // Then we load the user associated with the access token.
    // Tokens are stored against UIDs in the database.
    let user;
    try {
      user = await User.getById(uid);
    } catch (err) {
      if (isRedisUnavailableError(err)) return next(err);
      return next(new LogInError("NOUSER"));
    }

    if (!user) return next(new LogInError("NOUSER"));

    // Read the persisted flag before extend() overwrites it with a
    // forward-looking prediction of whether Stripe/PayPal state means the
    // account *should* be disabled - see dashboard/util/load-user.js.
    const isDisabled = user.isDisabled;
    const isClosed = closedAccount.isClosed(user);

    User.extend(user);

    // A subscription an admin has paused (scripts/user/pause-account.js)
    // stays disabled without billing even if its Stripe status still
    // reads past_due/unpaid - don't treat that as payable.
    const canPayToReactivate =
      user.needsToPay &&
      !(user.subscription && user.subscription.pause_collection);

    // A disabled account can still log in via a token and pay if that's
    // why it was disabled - see dashboard/util/load-user.js.
    // So can one closed because its subscription was cancelled, to restart,
    // export or delete until Blot deletes it
    if (isDisabled && !canPayToReactivate && !isClosed)
      return res.redirect("/sites/disabled");

    // A one-time link leads to the dashboard, unless it came from a
    // password reset email
    if (then !== "/sites/account/password/set") then = "/sites";

    // A link from an email proves access to the inbox, not to the
    // authenticator app, so it can't stand in for the second step
    if (await User.totp.isEnabled(user.uid)) {
      await pendingTotp.set(req, user.uid, then);
      return res.redirect("/sites/log-in/two-factor");
    }

    res.redirect(await completeLogin(req, res, user, then));
  } catch (err) {
    next(err);
  }
};
