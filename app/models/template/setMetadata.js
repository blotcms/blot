const _ = require("lodash");
const key = require("./key");
const client = require("models/client");
const getMetadata = require("./getMetadata");
const serialize = require("./util/serialize");
const metadataModel = require("./metadataModel");
const ensure = require("helper/ensure");
const injectLocals = require("./injectLocals");
const updateCdnManifest = require("./util/updateCdnManifest");
const cacheID = require("./util/cacheID");
const serializeRedisHashValues = require("models/redisHashSerializer");

// Resolves to whether anything changed. The template's CDN manifest is
// updated afterwards, changed or not, unless options.skipManifest (for a
// caller which updates it once it has saved everything, see readFromFolder).
module.exports = async function setMetadata(id, updates, options = {}) {
  ensure(id, "string").and(updates, "object");

  let metadata;

  try {
    metadata = await getMetadata(id);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }

  let changes;
  metadata = metadata || {};

  // By value: readFromFolder passes a fresh errors object on every sync,
  // which by identity would always count as a change and purge the blog
  for (const i in updates) {
    if (!_.isEqual(metadata[i], updates[i])) changes = true;
    metadata[i] = updates[i];
  }

  metadata.cdn = metadata.cdn || {};

  if (!metadata.owner)
    throw new Error("No owner: please specify an owner for this template");

  try {
    injectLocals(metadata.locals);
  } catch (e) {
    console.log("error injecting locals:", e);
  }

  const owner = metadata.owner;

  // Never write back the cacheID read above: a setView between that read
  // and this write may have replaced it, and restoring the old one would
  // let renders reuse views cached before that save (see util/cacheID).
  delete metadata.cacheID;
  if (changes) metadata.cacheID = cacheID.create();

  metadata = serializeRedisHashValues(serialize(metadata, metadataModel));

  await client.sAdd(key.blogTemplates(owner), id);
  await client.hSet(key.metadata(id), metadata);

  if (changes) await cacheID.bumpBlogIfInstalled(owner, id);

  if (!options.skipManifest) await updateCdnManifest(id);

  return changes;
};
