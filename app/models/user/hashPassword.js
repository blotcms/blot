const bcrypt = require("bcryptjs");
const { passwordIsTooLong } = require("./auth-limits");

module.exports = async function hashPassword(password) {
  if (passwordIsTooLong(password)) {
    throw new Error("Password is too long");
  }

  return await bcrypt.hash(password, 10);
};
