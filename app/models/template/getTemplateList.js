const client = require("../client");
const key = require("./key");
const getMetadata = require("./getMetadata");
const ensure = require("../../helper/ensure");

// The list of possible template choices
// for a given blog. Accepts a UID and
// returns an array of template metadata
// objects. Does not contain any view info
module.exports = async function getTemplateList(blogID) {
  ensure(blogID, "string");

  const results = await Promise.all([
    client.sMembers(key.blogTemplates("SITE")),
    client.sMembers(key.blogTemplates(blogID)),
  ]);
  const siteTemplates = results[0] || [];
  const blogTemplates = results[1] || [];
  const templateIDs = siteTemplates.concat(blogTemplates);

  // Every template's metadata is read at once rather than one after another,
  // keeping the order of the IDs. A template whose metadata can't be read is
  // skipped, not an error.
  const metadata = await Promise.all(
    templateIDs.map(function (id) {
      return getMetadata(id).catch(function () {
        return null;
      });
    })
  );

  return metadata.filter(Boolean);
};
