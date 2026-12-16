const client = require("models/client");
const Blog = require("models/blog");
const key = require("./key");
const getMetadata = require("./getMetadata");
const setMetadata = require("./setMetadata");
const drop = require("./drop");

// Carries a locally-edited template over to the template that was just built
// from its renamed folder: settings which live in Redis rather than in the
// folder's files are copied across, the blog is switched over if the old
// template was installed, and then the old template is dropped.
module.exports = async function renameLocalTemplate(blogID, fromID, toID) {
  const from = await getMetadata(fromID);
  const to = await getMetadata(toID);
  const blog = await Blog.get({ id: blogID });

  const changes = { localEditing: true };

  ["description", "thumb", "previewPath", "cloneFrom"].forEach(
    function (field) {
      if (from[field] !== undefined) changes[field] = from[field];
    }
  );

  changes.locals = Object.assign({}, from.locals, to.locals);

  // Switch first so the site never points at a template that's gone
  if (blog.template === fromID) await Blog.set(blogID, { template: toID });

  // The new template may already have been shared; its link is replaced by
  // the old template's, so don't leave it pointing here
  if (to.shareID && to.shareID !== from.shareID) {
    await client.del(key.share(to.shareID));
    changes.shareID = "";
  }

  await setMetadata(toID, changes);

  // Dropping removes the share link, so we re-point it afterwards
  const shareID = from.shareID;

  await drop.byID(blogID, fromID);

  if (shareID) {
    await setMetadata(toID, { shareID: shareID });
    await client.set(key.share(shareID), toID);
  }
};
