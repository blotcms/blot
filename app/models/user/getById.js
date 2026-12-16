const ensure = require("helper/ensure");
const client = require("models/client");
const key = require("./key");

module.exports = async function getById(uid) {
  ensure(uid, "string");

  let user = await client.get(key.user(uid));

  if (!user) return null;

  try {
    user = JSON.parse(user);
    ensure(user, "object");
  } catch (err) {
    throw new Error("BADJSON", { cause: err });
  }

  return user;
};
