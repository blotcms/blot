const User = require("../../models/user");
const LogInError = require("./logInError");
const isLimited = require("./rateLimitReset");
const { sendPasswordResetEmail } = require("./checkReset");
const { emailIsTooLong } = require("../../models/user/auth-limits");

// The reset form. It answers the same whether or not an account has this
// email, and whether or not the request is over a rate limit, so it can't
// be used to find out who has an account: the email goes out only for a
// known account under the limits. Both paths look the address up and the
// email itself is sent in the background, so they take about as long.
module.exports = async function requestReset(req, res, next) {
  try {
    const email = req.body && req.body.email;

    if (typeof email !== "string" || !email.trim())
      return next(new LogInError("NOEMAIL"));
    if (emailIsTooLong(email)) return next(new LogInError("EMAILTOOLONG"));

    // What they typed, not the stored address, which could differ in case
    res.locals.email = email.trim();

    const limited = await isLimited(req, res);
    const user = await User.getByEmail(email);

    if (user && !limited) await sendPasswordResetEmail(user.uid);

    res.locals.sent = true;
    res.locals.requested = true;
    res.render("dashboard/log-in/reset");
  } catch (err) {
    return next(err);
  }
};
