const ensure = require("../../helper/ensure");
const client = require("../client");
const key = require("./key");
const getById = require("./getById");

module.exports = async function getByPayPalSubscriptionId(subscriptionId) {
  ensure(subscriptionId, "string");

  const uid = await client.get(key.paypal(subscriptionId));

  if (!uid) return null;

  return await getById(uid);
};
