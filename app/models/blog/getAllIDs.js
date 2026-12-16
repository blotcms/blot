const client = require("models/client");
const key = require("./key");

module.exports = async function getAllIDs() {
  return client.sMembers(key.ids);
};
