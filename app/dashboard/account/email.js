const Express = require("express");
const Email = new Express.Router();
const config = require("../../config");
const User = require("../../models/user");
const Mail = require("../../helper/email");
const validateEmail = require("../../models/user/validate/email");
const { emailIsTooLong } = require("../../models/user/auth-limits");
const regenerateSession = require("../util/regenerate-session");
const escapeMarkdown = require("../util/escapeMarkdown");
const dailyLimit = require("../util/daily-limit");
const checkPassword = require("./util/checkPassword");
const passwordLimit = require("./util/passwordLimit");

// Changing the email asks for the password, then emails a link to the new
// address. Opening it, signed in to the same account, makes the change,
// tells the old address and signs out every other session. Someone holding
// a stolen session can't move the account to an address of theirs and then
// reset its password there.

// Each request emails an address someone typed
const LINKS_PER_DAY = 5;

const EXPIRED =
  "This link has expired or was already used. Please change your email again.";

Email.route("/")

  .all(requirePassword)

  .get(function (req, res) {
    res.render("dashboard/account/email", {
      title: "Change your email",
      breadcrumb: "Email",
    });
  })

  .post(passwordLimit, checkPassword, async function (req, res, next) {
    try {
      if (typeof req.body.email !== "string" || !req.body.email) {
        return next(new Error("Please specify an email address"));
      }

      if (emailIsTooLong(req.body.email)) {
        return next(new Error("Email address is too long"));
      }

      // Normalised, and refused if another account has it
      const email = await validateEmail(req.user, req.body.email);

      if (email === req.user.email) {
        return res.redirect(req.baseUrl + req.path);
      }

      if (await dailyLimit(sentKey(req.user.uid), LINKS_PER_DAY)) {
        return next(
          new Error(
            "You've asked for too many links today. Try again tomorrow."
          )
        );
      }

      const token = await User.emailChange.create(req.user.uid, email);

      await Mail.EMAIL_CHANGE_CONFIRM(null, {
        email: email,
        url: config.protocol + config.host + req.baseUrl + "/confirm/" + token,
      });

      res.message(
        req.baseUrl,
        "We sent a confirmation link to " +
          email +
          ". Open it to finish changing your email."
      );
    } catch (err) {
      next(err);
    }
  });

// The link from the email. Mail apps and scanners open links to check them,
// so opening it only shows a button, which makes the change.
Email.route("/confirm/:token")

  .all(loadChange)

  .get(function (req, res) {
    res.render("dashboard/account/email-confirm", {
      title: "Confirm your new email",
      newEmail: req.emailChange.email,
    });
  })

  .post(async function (req, res, next) {
    try {
      const change = await User.emailChange.claim(req.params.token);

      if (!change || change.uid !== req.user.uid) {
        return res.message(req.baseUrl, new Error(EXPIRED));
      }

      const former = req.user.email;

      try {
        // Refuses an address another account took meanwhile
        await User.set(req.user.uid, { email: change.email });
      } catch (err) {
        if (err.code === "EEXISTS") return res.message(req.baseUrl, err);
        throw err;
      }

      if (former && former !== change.email) {
        Mail.EMAIL_CHANGED(null, {
          email: former,
          // Escaped for the Markdown body
          newEmail: escapeMarkdown(change.email),
        });
      }

      // A session someone else holds can't carry on with the new address
      await User.endSessions(req.user.uid, { req: req });
      await regenerateSession(req, regenerateSession.ALL);

      res.message("/sites/account", "Saved your new email address");
    } catch (err) {
      next(err);
    }
  });

function sentKey(uid) {
  return "user:" + uid + ":email_change_sent";
}

// The password is asked for, so an account without one sets one first, as
// for two-factor authentication
function requirePassword(req, res, next) {
  if (!req.user.hasPassword) return res.redirect("/sites/account/password/set");
  next();
}

// The pending change in the link, for the signed-in account it was made by.
// Someone opening it signed out logs in and comes back here.
async function loadChange(req, res, next) {
  let change;

  try {
    change = await User.emailChange.get(req.params.token);
  } catch (err) {
    return next(err);
  }

  if (!change) return res.message(req.baseUrl, new Error(EXPIRED));

  if (change.uid !== req.user.uid) {
    return res.message(
      req.baseUrl,
      new Error(
        "This link is for another account. Log in to that account, then open the link again."
      )
    );
  }

  req.emailChange = change;
  next();
}

module.exports = Email;
