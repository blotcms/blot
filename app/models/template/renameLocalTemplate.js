var Blog = require("models/blog");
var getMetadata = require("./getMetadata");
var setMetadata = require("./setMetadata");
var drop = require("./drop");

// Carries a locally-edited template over to the template that was just built
// from its renamed folder: settings which live in Redis rather than in the
// folder's files are copied across, the blog is switched over if the old
// template was installed, and then the old template is dropped.
module.exports = async function renameLocalTemplate(blogID, fromID, toID) {
  var from = await getMetadata(fromID);
  var to = await getMetadata(toID);
  var blog = await Blog.get({ id: blogID });

  var changes = { localEditing: true };

  ["description", "thumb", "previewPath", "cloneFrom"].forEach(
    function (field) {
      if (from[field] !== undefined) changes[field] = from[field];
    }
  );

  changes.locals = Object.assign({}, from.locals, to.locals);

  // Switch first so the site never points at a template that's gone
  if (blog.template === fromID) await Blog.set(blogID, { template: toID });

  await setMetadata(toID, changes);

  await drop.byID(blogID, fromID);
};
