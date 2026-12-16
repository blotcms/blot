const client = require("models/client");
const key = require("./key");

module.exports = async function getAllIds() {
  return await client.sMembers(key.uids);
};
