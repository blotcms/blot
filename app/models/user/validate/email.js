const ensure = require("../../../helper/ensure");
const getByEmail = require("../getByEmail");
const { emailIsTooLong } = require("../auth-limits");

module.exports = async function validateEmail(user, email) {
  ensure(user, "object").and(email, "string");

  // Normalize the email, case sensitivity confuses users
  email = email.trim().toLowerCase().replace(" ", "");

  if (!email) throw new Error("Please enter an email");

  if (emailIsTooLong(email)) throw new Error("Email address is too long");

  // Anchored, and the domain's labels hold no dots, so there is one way to
  // match and nothing to backtrack over
  const emailRegex = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;

  if (!emailRegex.test(email)) throw new Error("Please enter a valid email");

  const otheruser = await getByEmail(email);

  if (otheruser && otheruser.uid !== user.uid) {
    const err = new Error("This email is in use.");
    err.code = "EEXISTS";
    throw err;
  }

  // this email is free!
  return email;
};
