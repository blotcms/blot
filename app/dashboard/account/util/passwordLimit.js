const { rateLimit } = require("express-rate-limit");

// Wrong passwords to the forms that ask for the account's password again
// (deleting the account or a site, changing the password), per account. Each
// check is a bcrypt comparison, so without a limit a signed-in session could
// guess the password or tie up the process. A right password is not counted:
// checkPassword marks the request and the count is taken back when it ends.
// The count is per process, which is enough to stop a loop of requests.
const passwordLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  keyGenerator: (req) => req.user.uid,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req) => req.passwordMatched === true,
  handler: (req, res, next) =>
    next(
      new Error(
        "Too many incorrect passwords. Please wait a few minutes and try again."
      )
    ),
});

module.exports = passwordLimit;
