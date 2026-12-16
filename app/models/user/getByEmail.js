const ensure = require("helper/ensure");
const client = require("models/client");
const key = require("./key");
const getById = require("./getById");

module.exports = async function getBy(email) {
  ensure(email, "string");

  email = email.trim().toLowerCase();

  const uid = await client.get(key.email(email));

  if (!uid) return null;

  return await getById(uid);
};
