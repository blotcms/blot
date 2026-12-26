const Tags = require("../../../../models/tags");

// Loads the posts with each tag into tag.entries, which until then holds only
// placeholders to count (models/tags/list), for a view that lists them:
// {{#all_tags}}{{#entries}}...{{/entries}}{{/all_tags}}. parseTemplate records
// that as retrieve.all_tags.entries.
module.exports = async function tagEntries(req, name, tags, pathPrefix) {
  const requested = req.retrieve && req.retrieve[name];

  if (!requested || !requested.entries) return tags;

  // One tag at a time, so a site with many tags doesn't read them all at once
  for (const tag of tags) {
    if (!tag.entries.length) continue;

    const { entries } = await Tags.getCachedTagged(req.blog.id, tag.slug, {
      limit: tag.entries.length,
      offset: 0,
      pathPrefix,
      cacheID: req.blog.cacheID,
      log: req.log,
    });

    tag.entries = entries;
  }

  return tags;
};
