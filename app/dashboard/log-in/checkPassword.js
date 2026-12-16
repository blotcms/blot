var User = require("../../models/user");
var LogInError = require("./logInError");
var authenticate = require("./authenticate");
var pendingTotp = require("./pendingTotp");
var { passwordIsTooLong } = require("../../models/user/auth-limits");
var safeThen = require("./safeThen");

module.exports = async function checkPassword(req, res, next) {
  try {
    var user = req.user;
    var password = req.body && req.body.password;
    var then = safeThen(req.query.then || req.body.then);

    if (password === "") {
      return next(new LogInError("NOPASSWORD"));
    }

    if (password === undefined) {
      return res.render("dashboard/log-in/password");
    }

    if (passwordIsTooLong(password)) {
      return next(new LogInError("PASSWORDTOOLONG"));
    }

    const match = await User.checkPassword(user.uid, password);

    if (!match) return next(new LogInError("BADPASSWORD"));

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
