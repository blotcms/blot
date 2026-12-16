var ensure = require("../../helper/ensure");
var client = require("../client");
var key = require("./key");
var getById = require("./getById");

module.exports = async function getByCustomerId(customerId) {
  ensure(customerId, "string");

  var uid = await client.get(key.customer(customerId));

  if (!uid) return null;

  return await getById(uid);
};
