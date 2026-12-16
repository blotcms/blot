const Blog = require("../../models/blog");
const seize = require("../../sync/seize");
const database = require("./database");
const forget = require("./forget");
const removeFolderAccess = require("./serviceAccount/removeFolderAccess");
const placeholders = require("../util/placeholders");

// Disconnect wins over a running sync: it takes the blog's folder lock from
// whatever holds it (sync/seize.js). The sync is stopped, its requests to
// Drive are cut off, and its writes to the folder and to Drive's records
// throw (database/refuseAfterAbort.js), so it can't write the folder's
// mapping back after forget has deleted it.
async function disconnect(blogID) {
  let account;

  await seize(
    blogID,
    async () => {
      account = await database.blog.get(blogID);
      await forget(blogID);
    },
    { reason: "disconnect" }
  );

  // Blot stops reaching the folder, so it gives up its access to it too,
  // unless another blog still syncs the same folder through the same
  // service account. Best effort: an error is logged, never thrown.
  if (account?.folderId && !(await stillUsed(account)))
    await removeFolderAccess(account);

  // Their bytes are only in Drive, which Blot can no longer reach. After the
  // seize, since this takes the lock itself; a sync that starts in between
  // finds no account and does nothing.
  await placeholders.removeAtDisconnect(blogID);

  // An error clearing the blog's client is ignored, as before
  try {
    await Blog.set(blogID, { client: "" });
  } catch (err) {}
}

// Whether another blog's account names the folder on the same service
// account. Runs after forget, so the disconnected blog's own account is gone.
async function stillUsed({ folderId, serviceAccountId }) {
  let used = false;
  await database.blog.iterate(async (otherID, other) => {
    if (
      other?.folderId === folderId &&
      other?.serviceAccountId === serviceAccountId
    )
      used = true;
  });
  return used;
}

module.exports = disconnect;
