var ensure = require("helper/ensure");
var getByEmail = require("../getByEmail");
var { emailIsTooLong } = require("../auth-limits");

// An email that can't be used throws an error with a code: EINVALID, or
// EEXISTS when another account has it. Sign up tells them apart from a
// failure (dashboard/sign-up/index.js)
function invalid(message) {
  var err = new Error(message);
  err.code = "EINVALID";
  return err;
}

module.exports = async function validateEmail(user, email) {
  ensure(user, "object").and(email, "string");

  // Normalize the email, case sensitivity confuses users
  email = email.trim().toLowerCase().replace(" ", "");

  if (!email) throw invalid("Please enter an email");

  if (emailIsTooLong(email)) throw invalid("Email address is too long");

  var emailRegex = /[^\s@]+@[^\s@]+\.[^\s@]+/;

  if (!emailRegex.test(email)) throw invalid("Please enter a valid email");

  var otheruser = await getByEmail(email);

  if (otheruser && otheruser.uid !== user.uid) {
    var err = new Error("This email is in use.");
    err.code = "EEXISTS";
    throw err;
  }

  // this email is free!
  return email;
};
