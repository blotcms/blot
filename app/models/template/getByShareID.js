const key = require("./key");
const client = require("models/client");
const getMetadata = require("./getMetadata");

module.exports = async function getByShareID(shareID) {
  const id = await client.get(key.share(shareID));

  if (!id) {
    throw new Error("No template with shareID: " + shareID);
  }

  return getMetadata(id);
};
