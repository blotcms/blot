const makeSlug = require("../../../helper/makeSlug");
const {
  MAX_DEDUPLICATION_ATTEMPTS,
} = require("../../../dashboard/site/template/save/constants");
const makeID = require("./makeID");
const getMetadata = require("../getMetadata");

function buildSlug(baseSlug, attempt) {
  if (attempt === 1) return baseSlug;

  const suffix = "-" + attempt;
  const trimmedBase = baseSlug.slice(0, 30 - suffix.length) || baseSlug;

  return makeSlug((trimmedBase + suffix).slice(0, 30));
}

// Forks a SITE-owned template into a blog's namespace, reusing an
// existing fork if one is already present. Returns the forked template ID
// or the original template ID if no forking was required.
module.exports = async function forkSiteTemplate(blogID, templateID) {
  // circular dependency so we import here
  const create = require("../create");

  if (!templateID || templateID.indexOf("SITE:") !== 0) return templateID;

  const siteTemplate = await getMetadata(templateID);
  const baseName = siteTemplate.name;
  const baseSlug =
    siteTemplate.slug || makeSlug(siteTemplate.name).slice(0, 30);

  for (let attempt = 1; attempt <= MAX_DEDUPLICATION_ATTEMPTS; attempt++) {
    const suffix = attempt === 1 ? "" : " " + attempt;
    const deduplicatedName = baseName + suffix;
    const deduplicatedSlug = buildSlug(baseSlug, attempt);
    const forkID = makeID(blogID, deduplicatedName);

    try {
      const existingFork = await getMetadata(forkID);
      if (existingFork) return forkID;
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }

    try {
      const forkMetadata = await create(blogID, deduplicatedName, {
        name: deduplicatedName,
        slug: deduplicatedSlug,
        cloneFrom: templateID,
      });

      return forkMetadata.id;
    } catch (err) {
      if (err.code === "EEXISTS" && attempt < MAX_DEDUPLICATION_ATTEMPTS) {
        continue;
      }

      throw err;
    }
  }

  throw new Error("Unable to fork template after maximum attempts");
};
