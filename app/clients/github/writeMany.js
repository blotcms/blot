const guard = require("../../storage/folder/guard");
const storage = require("../../storage/folder");
const shouldIgnoreFile = require("../util/shouldIgnoreFile");
const commitChanges = require("./commit");

// Writes many files from disk (an import, say) as one commit, then copies
// them into Blot's folder. files is [{ path, sourcePath }], the sources
// staying the caller's. A path the client ignores refuses the whole call
// before anything is sent, as Git's writeMany does; commit.js refuses a ".."
// path and a file over GitHub's limit the same way.
//
// Only called inside a sync of the blog, which holds the folder's lock.
module.exports = async function writeMany(blogID, files, options = {}) {
  for (const file of files) {
    if (shouldIgnoreFile(file.path)) {
      throw new Error(`Cannot write ignored file: ${file.path}`);
    }
  }

  guard.check(blogID);

  await commitChanges(
    blogID,
    files.map((file) => ({ path: file.path, sourcePath: file.sourcePath })),
    { message: options.message }
  );

  for (const file of files) {
    await storage.writeFrom(blogID, file.path, file.sourcePath);
  }
};
