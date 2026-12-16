const Express = require("express");
const TwoFactor = new Express.Router();
const qrcode = require("qrcode-generator");
const User = require("models/user");
const regenerateSession = require("dashboard/util/regenerate-session");
const checkPassword = require("./util/checkPassword");
const passwordLimit = require("./util/passwordLimit");

// A secret waiting to be confirmed with a code is kept in the session,
// encrypted, for ten minutes
const SETUP_TTL_MS = 10 * 60 * 1000;

// These pages show a secret or backup codes, which must not be kept in
// the browser's cache
function noStore(req, res, next) {
  res.set("Cache-Control", "no-store");
  next();
}

TwoFactor.use(noStore);

// Whether it is on, for the routes and views below
TwoFactor.use(async function (req, res, next) {
  try {
    req.user.totpEnabled = await User.totp.isEnabled(req.user.uid);
    next();
  } catch (err) {
    next(err);
  }
});

TwoFactor.route("/").get(async function (req, res, next) {
  try {
    const backupCodes = req.user.totpEnabled
      ? await User.totp.countBackupCodes(req.user.uid)
      : 0;

    res.render("dashboard/account/two-factor", {
      title: "Two-factor authentication",
      backupCodes: backupCodes,
      oneBackupCode: backupCodes === 1,
    });
  } catch (err) {
    next(err);
  }
});

TwoFactor.route("/enable")

  .all(requirePassword, requireDisabled)

  .get(function (req, res, next) {
    // Asks for the password once, then shows the QR code until it expires
    if (pendingSecret(req)) return renderSetup(req, res, next);

    res.render("dashboard/account/two-factor-enable", {
      title: "Turn on two-factor authentication",
    });
  })

  // Wrong codes count towards the same limit as wrong passwords
  .post(
    passwordLimit,
    function (req, res, next) {
      // The form under the QR code sends a code, the one before it a password
      if (req.body.code !== undefined) return confirmSetup(req, res, next);
      next();
    },
    checkPassword,
    beginSetup
  );

TwoFactor.route("/disable")

  .all(requireEnabled)

  .get(function (req, res) {
    res.render("dashboard/account/two-factor-disable", {
      title: "Turn off two-factor authentication",
    });
  })

  .post(passwordLimit, checkPassword, async function (req, res, next) {
    try {
      await User.totp.disable(req.user.uid);
      await User.endSessions(req.user.uid, { req: req });
      await regenerateSession(req, regenerateSession.ALL);
      res.message(req.baseUrl, "Two-factor authentication is now off.");
    } catch (err) {
      next(err);
    }
  });

TwoFactor.route("/backup-codes")

  .all(requireEnabled)

  .get(function (req, res) {
    res.render("dashboard/account/two-factor-backup-codes-form", {
      title: "New backup codes",
    });
  })

  .post(passwordLimit, checkPassword, async function (req, res, next) {
    try {
      const codes = await User.totp.regenerateBackupCodes(req.user.uid);

      // Someone else may have the old codes, and a session of theirs
      await User.endSessions(req.user.uid, { req: req });
      await regenerateSession(req, regenerateSession.ALL);

      res.render("dashboard/account/two-factor-backup-codes", {
        title: "Your new backup codes",
        codes: codes,
      });
    } catch (err) {
      next(err);
    }
  });

// Turning it on and off asks for the password, so an account without one
// sets one first
function requirePassword(req, res, next) {
  if (!req.user.hasPassword) return res.redirect("/sites/account/password/set");
  next();
}

function requireEnabled(req, res, next) {
  if (!req.user.totpEnabled) return res.redirect(req.baseUrl);
  next();
}

function requireDisabled(req, res, next) {
  if (req.user.totpEnabled) return res.redirect(req.baseUrl);
  next();
}

function pendingSecret(req) {
  const pending = req.session.pendingTotpSetup;

  if (!pending) return null;

  if (Date.now() - pending.createdAt > SETUP_TTL_MS) {
    delete req.session.pendingTotpSetup;
    return null;
  }

  try {
    return User.totp.decryptSecret(pending.secret);
  } catch (err) {
    delete req.session.pendingTotpSetup;
    return null;
  }
}

function beginSetup(req, res, next) {
  req.session.pendingTotpSetup = {
    secret: User.totp.encryptSecret(User.totp.generateSecret()),
    createdAt: Date.now(),
  };

  renderSetup(req, res, next);
}

function renderSetup(req, res, next) {
  try {
    const secret = pendingSecret(req);
    const qr = qrcode(0, "M");

    const keyUri = User.totp.keyUri(req.user.email, secret);

    qr.addData(keyUri);
    qr.make();

    res.render("dashboard/account/two-factor-setup", {
      title: "Turn on two-factor authentication",
      // Groups of four, as most apps show it, and easier to copy by hand
      secret: secret.match(/.{1,4}/g).join(" "),
      // Opens the authenticator app on a phone, which can't scan its own
      // screen
      keyUri: keyUri,
      qrCode: qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true }),
    });
  } catch (err) {
    next(err);
  }
}

async function confirmSetup(req, res, next) {
  try {
    const secret = pendingSecret(req);

    if (!secret)
      return next(
        new Error("That took more than ten minutes. Please start again.")
      );

    const code = User.totp.canonical(req.body.code);

    // The code is claimed as well as checked, so it can't then be used
    // again to log in while it is still valid
    if (
      !User.totp.verify(secret, code) ||
      !(await User.totp.claimCode(req.user.uid, code))
    ) {
      return next(new Error("That code was not right. Please try again."));
    }

    // A right code is not counted by passwordLimit
    req.passwordMatched = true;

    const codes = await User.totp.enable(req.user.uid, secret);

    // Ends the sessions signed in without a code, often the reason it was
    // turned on
    await User.endSessions(req.user.uid, { req: req });
    await regenerateSession(req, regenerateSession.ALL);

    delete req.session.pendingTotpSetup;

    res.render("dashboard/account/two-factor-backup-codes", {
      title: "Your backup codes",
      codes: codes,
      message: { text: "Two-factor authentication is on." },
    });
  } catch (err) {
    next(err);
  }
}

module.exports = TwoFactor;
