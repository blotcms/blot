const User = require("../../models/user");
const LogInError = require("./logInError");
const authenticate = require("./authenticate");
const pendingTotp = require("./pendingTotp");
const { passwordIsTooLong } = require("../../models/user/auth-limits");
const safeThen = require("./safeThen");
const passwordLimit = require("./passwordLimit");

// One line per wrong password and per refused attempt, so an account under
// attack can be found in the app log: the access log has no email address.
function log(event, req, user) {
  console.log(
    `[log-in] ${event} uid=${user.uid} email=${user.email} ip=${req.ip}`
  );
}

module.exports = async function checkPassword(req, res, next) {
  try {
    const user = req.user;
    const password = req.body && req.body.password;
    const then = safeThen(req.query.then || req.body.then);

    if (password === "") {
      return next(new LogInError("NOPASSWORD"));
    }

    if (password === undefined) {
      return res.render("dashboard/log-in/password");
    }

    if (passwordIsTooLong(password)) {
      return next(new LogInError("PASSWORDTOOLONG"));
    }

    if (await passwordLimit.isLimited(user.uid)) {
      log("too many wrong passwords", req, user);
      return next(new LogInError("TOOMANYPASSWORDS"));
    }

    const match = await User.checkPassword(user.uid, password);

    if (!match) {
      await passwordLimit.recordFailure(user.uid);
      log("wrong password", req, user);
      return next(new LogInError("BADPASSWORD"));
    }

    // The right password is only the first step for an account with
    // two-factor authentication on
    if (await User.totp.isEnabled(user.uid)) {
      await pendingTotp.set(req, user.uid, then);
      return res.redirect("/sites/log-in/two-factor");
    }

    await authenticate(req, res, user);

    return res.redirect(then);
  } catch (err) {
    return next(err);
  }
};
