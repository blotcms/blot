const bcrypt = require("bcryptjs");
const getById = require("./getById");
const ensure = require("../../helper/ensure");

module.exports = async function checkPassword(uid, password) {
  ensure(uid, "string").and(password, "string");

  const user = await getById(uid);

  if (!user) throw new Error("No user");

  return await bcrypt.compare(password, user.passwordHash);
};
