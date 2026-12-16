const ensure = require("../../helper/ensure");
const client = require("../client");
const key = require("./key");
const getById = require("./getById");

module.exports = async function getByCustomerId(customerId) {
  ensure(customerId, "string");

  const uid = await client.get(key.customer(customerId));

  if (!uid) return null;

  return await getById(uid);
};
