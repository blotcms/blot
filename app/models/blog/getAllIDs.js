const client = require("../client");
const key = require("./key");

module.exports = async function getAllIDs() {
  return client.sMembers(key.ids);
};
