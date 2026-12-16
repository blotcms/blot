const User = require("../../models/user");
const LogInError = require("./logInError");
const completeLogin = require("./completeLogin");
const pendingTotp = require("./pendingTotp");

// The second step of logging in to an account with two-factor
// authentication: a code from the authenticator app, or a backup code
module.exports = async function checkTotp(req, res, next) {
  try {
    const pending = pendingTotp.get(req);
    const code = req.body && req.body.code;

    if (!pending) return res.redirect("/sites/log-in");

    if (!code || typeof code !== "string")
      return next(new LogInError("NOTOTPCODE"));

    const method = await User.totp.check(pending.uid, code);

    if (!method) return next(new LogInError("BADTOTPCODE"));

    const user = await User.getById(pending.uid);

    if (!user) return next(new LogInError("NOUSER"));

    pendingTotp.clear(req);

    res.redirect(await completeLogin(req, res, user, pending.then));
  } catch (err) {
    next(err);
  }
};
