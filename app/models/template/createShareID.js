const key = require("./key");
const client = require("models/client");
const getMetadata = require("./getMetadata");
const setMetadata = require("./setMetadata");
const { v4: uuid } = require("uuid");

module.exports = async function createShareID(templateID) {
  const template = await getMetadata(templateID);

  template.shareID = uuid();
  await setMetadata(templateID, template);
  await client.set(key.share(template.shareID), templateID);

  return template.shareID;
};
