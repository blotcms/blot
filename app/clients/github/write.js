const guard = require("../../storage/folder/guard");
const storage = require("../../storage/folder");
const shouldIgnoreFile = require("../util/shouldIgnoreFile");
const commitChanges = require("./commit");

// Commits a file Blot writes (a draft preview, a template file, an upload)
// to the site's folder in its repository, then writes it to Blot's folder.
// GitHub first, as Dropbox does: a process killed between the two leaves a
// file only GitHub has, which the next pull downloads, rather than one only
// Blot has, which the next full pull would delete.
//
// Only called inside a sync of the blog, which holds the folder's lock.
module.exports = async function write(blogID, path, contents) {
  if (shouldIgnoreFile(path)) {
    throw new Error(`Cannot write ignored file: ${path}`);
  }

  // A disconnect has stopped the sync this runs in (sync/seize.js): the
  // write to Blot's folder below would be refused, so don't commit either
  guard.check(blogID);

  await commitChanges(blogID, [{ path, contents }]);
  await storage.write(blogID, path, contents);
};
