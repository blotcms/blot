const regenerateSession = require("dashboard/util/regenerate-session");

// The fields a signed-out session may hold that are still read once signed
// in: the site transfer link that was opened (dashboard/account/transfer.js)
// and the template chosen from a sign-up link (dashboard/account/create-site.js).
// Everything else stays with the old session ID.
const KEEP = ["transferToken", "signupTemplate"];

// Signs the session in, on a new session ID: log-in, the two-factor step and
// sign-up all end here
async function authenticate(req, res, user) {
  await regenerateSession(req, KEEP);

  res.cookie("signed_into_blot", "true", {
    domain: "",
    path: "/",
    secure: true,
    httpOnly: false,
    maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
    sameSite: "Lax",
  });

  req.session.uid = user.uid;

  // A session which signed in before the account last ended its sessions
  // is signed out (models/user/sessions)
  req.session.authenticatedAt = Date.now();
}

module.exports = authenticate;
module.exports.KEEP = KEEP;
