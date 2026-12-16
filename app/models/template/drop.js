var getAllViews = require("./getAllViews");
var ensure = require("../../helper/ensure");
var client = require("../client");
var key = require("./key");
var makeID = require("./util/makeID");
var cacheID = require("./util/cacheID");
var generateCdnUrl = require("./util/generateCdnUrl");
var purgeQueue = require("../../cdn/purgeQueue");

// Deletes owner's template named templateName, found by the id makeID gives
// that name. To delete a template you already have, use drop.byID with its id:
// an older template's id need not be makeID of its slug.
module.exports = async function drop(owner, templateName) {
  return dropByID(owner, makeID(owner, templateName));
};

module.exports.byID = dropByID;

// Only owner's own templates: a SITE template (or another blog's) shares no
// prefix with owner, so it can never be dropped on owner's behalf
async function dropByID(owner, templateID) {
  ensure(owner, "string").and(templateID, "string");

  if (templateID.indexOf(owner + ":") !== 0)
    throw new Error("Template " + templateID + " is not owned by " + owner);

  var multi = client.multi();

  var views, metadata;

  try {
    var result = await getAllViews(templateID);
    views = result.views;
    metadata = result.metadata;
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    metadata = null;
    views = {};
  }

  views = views || {};

  var cdnManifest =
    metadata && metadata.cdn && typeof metadata.cdn === "object"
      ? metadata.cdn
      : {};
  var purgeUrls = [];

  for (var target in cdnManifest) {
    if (!Object.prototype.hasOwnProperty.call(cdnManifest, target)) continue;

    var hash = cdnManifest[target];
    if (typeof hash !== "string" || hash.length < 4) continue;

    try {
      purgeUrls.push(generateCdnUrl(target, hash));
    } catch (e) {
      console.error("Error generating CDN purge URL:", e);
    }

    multi.del(key.renderedOutput(hash));
  }

  // The template no longer depends on any files in its blog's folder
  // (see util/updateCdnManifest)
  var fileDependencies =
    metadata && Array.isArray(metadata.fileDependencies)
      ? metadata.fileDependencies
      : [];
  var dependencyOwner = metadata && metadata.owner ? metadata.owner : owner;

  fileDependencies.forEach(function (file) {
    multi.sRem(key.templateDependents(dependencyOwner, file), templateID);
  });

  // Nor should a sync regenerate its manifest (see
  // sync/update/regenerateTemplateManifests, which retries failures)
  multi.sRem(key.templateManifestsPending(dependencyOwner), templateID);

  multi.sRem(key.blogTemplates(owner), templateID);
  multi.del(key.metadata(templateID));
  multi.del(key.urlPatterns(templateID));
  multi.del(key.allViews(templateID));
  multi.del(key.viewSources(templateID));
  multi.del(key.manifestPending(templateID));

  if (metadata && metadata.shareID) {
    multi.del(key.share(metadata.shareID));
  }

  for (var i in views) {
    multi.del(key.view(templateID, views[i].name));
    multi.del(key.url(templateID, views[i].url));
  }

  await multi.exec();

  const ownerID = metadata && metadata.owner ? metadata.owner : owner;

  // Purged in the background (cdn/purgeQueue)
  await purgeQueue.add(purgeUrls);

  await cacheID.bumpBlogIfInstalled(ownerID, templateID);

  return "Deleted " + templateID;
}
