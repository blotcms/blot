const key = require("./key");
const client = require("models/client");
const getByShareID = require("./getByShareID");
const setMetadata = require("./setMetadata");

module.exports = async function dropShareID(shareID) {
  const template = await getByShareID(shareID);

  template.shareID = "";
  await setMetadata(template.id, template);
  await client.del(key.share(shareID));
};
