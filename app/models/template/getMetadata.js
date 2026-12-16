const key = require("./key");
const client = require("models/client");
const deserialize = require("./util/deserialize");
const metadataModel = require("./metadataModel");

module.exports = async function getMetadata(id) {
  let metadata = await client.hGetAll(key.metadata(id));
  const rawHasFields = metadata && Object.keys(metadata).length > 0;

  if (!rawHasFields) {
    const err = new Error("No template: " + id);
    err.code = "ENOENT";
    throw err;
  }

  metadata = deserialize(metadata, metadataModel);

  const metadataHasFields = metadata && Object.keys(metadata).length > 0;

  if (!metadataHasFields) {
    const err = new Error("No template: " + id);
    err.code = "ENOENT";
    throw err;
  }

  metadata.cdn = metadata.cdn || {};

  return metadata;
};
