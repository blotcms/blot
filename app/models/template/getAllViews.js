const key = require("./key");
const client = require("../client");
const ensure = require("../../helper/ensure");
const getMultipleViews = require("./getMultipleViews");
const getMetadata = require("./getMetadata");

// Resolves to { views, metadata }. Rejects with an ENOENT error when the
// template has no metadata.
module.exports = async function getAllViews(name) {
  ensure(name, "string");

  const viewNames = await client.sMembers(key.allViews(name));
  const metadata = await getMetadata(name);

  const views = await getMultipleViews(name, viewNames);

  return { views, metadata };
};
