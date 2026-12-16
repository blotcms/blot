const guard = require("../../storage/folder/guard");
const storage = require("../../storage/folder");
const commitChanges = require("./commit");

// Commits the removal of a file Blot removes from the site's folder in its
// repository, then removes it from Blot's folder, in that order (see
// write.js). A folder takes every file under it with it, in one commit.
//
// Only called inside a sync of the blog, which holds the folder's lock.
module.exports = async function remove(blogID, path) {
  guard.check(blogID);

  await commitChanges(blogID, [{ path, remove: true }]);
  await storage.remove(blogID, path);
};
