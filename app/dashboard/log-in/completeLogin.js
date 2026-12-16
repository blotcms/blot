const User = require("../../models/user");
const authenticate = require("./authenticate");

// Signs the user in once every step is done and resolves with where to go
// next, `then`, already checked by the caller.
module.exports = async function completeLogin(req, res, user, then) {
  await authenticate(req, res, user);

  // The page that sets a new password after a reset email needs a token,
  // which lets the password be set without the old one. It's kept in the
  // session rather than the URL to keep the address tidy.
  if (then === "/sites/account/password/set") {
    req.session.passwordSetToken = await User.generateAccessToken({
      uid: user.uid,
    });
  }

  return then;
};
