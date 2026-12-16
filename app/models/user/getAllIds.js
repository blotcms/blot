const client = require("../client");
const key = require("./key");

module.exports = async function getAllIds() {
  return await client.sMembers(key.uids);
};
