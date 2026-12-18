const User = require("../../models/user");
const Email = require("../../helper/email");
const format = require("url").format;
const NOTOKEN = "Could not generate a token";
const config = require("../../config");
const isLimited = require("./rateLimitReset");
const generateAccessToken = User.generateAccessToken;

// On the log-in form. Some people have not yet set up a password, so they
// are sent a link to set one instead of being asked for it. Requests to
// reset a password go to /reset (requestReset.js), which answers the same
// whether or not there is an account; this form already tells them apart.
async function checkReset(req, res, next) {
  try {
    const user = req.user;

    if (user.passwordHash !== "") return next();

    if (!(await isLimited(req, res))) await sendPasswordResetEmail(user.uid);

    res.locals.sent = true;
    res.locals.hasPassword = false;
    res.render("dashboard/log-in/reset");
  } catch (err) {
    return next(err);
  }
}

// Issues a one-time log-in link that leads to the password page and starts
// the email that carries it. Resolves once the token is stored; the email
// is sent in the background (helper/email logs a failure).
async function sendPasswordResetEmail(uid) {
  const token = await generateAccessToken({ uid });

  if (!token) throw new Error(NOTOKEN);

  // The full one-time log-in link to be sent to the user
  const url = format({
    protocol: "https",
    host: config.host,
    pathname: "/sites/log-in",
    query: {
      token: token,
      then: "/sites/account/password/set",
    },
  });

  Email.SET_PASSWORD(uid, { url: url });
}

module.exports = checkReset;
module.exports.sendPasswordResetEmail = sendPasswordResetEmail;
