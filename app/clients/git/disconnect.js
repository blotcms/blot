const folder = require("../../storage/folder");
const Blog = require("../../models/blog");
const User = require("../../models/user");
const database = require("./database");
const repo = require("./repo");

// The git token is account-wide: every site the owner has connected to
// git shares it, so it can only be flushed with the owner's last git site.
// exceptBlogID, the site being disconnected, doesn't count.
async function flushTokenIfUnused(uid, exceptBlogID) {
  const user = await User.getById(uid);

  const otherBlogIDs = ((user && user.blogs) || []).filter(function (id) {
    return id !== exceptBlogID;
  });

  for (const id of otherBlogIDs) {
    const otherBlog = await Blog.get({ id: id });
    if (otherBlog && otherBlog.client === "git") return;
  }

  await database.flush(uid);
}

// Called when the user disconnects the client, and when the blog is deleted.
// It needs nothing from the blog folder, so a blog whose folder is already
// gone is disconnected, and its repository removed, all the same.
//
// It holds the blog's folder lock, seized from whatever holds it (sync.seize):
// a push's sync or a setup still running is told to stop and gives the lock
// up, so it can't record its commit as applied, or put a repository in the
// store, after this has removed them.
async function disconnect(blogID) {
  await require("../../sync").seize(blogID, () => disconnectLocked(blogID), {
    reason: "disconnect",
  });
}

async function disconnectLocked(blogID) {
  // TODO, this shit should be handled at the next layer up
  // we shouldn't worry about setting blog.client to ""
  const blog = await Blog.get({ id: blogID });

  if (!blog) throw new Error("No blog");

  await Blog.set(blogID, { client: "" });

  // The blog's repository in the git store. After the client is unset,
  // so no other process starts writing to it again. Never fails the
  // disconnect.
  await repo.remove(blog.id);

  await removeRepository(blog);
}

async function removeRepository(blog) {
  // The setup status is the owner's (create.js writes it under blog.owner),
  // and the mark of a setup in progress the blog's
  await database.removeStatus(blog.owner);
  await database.clearCreating(blog.id);
  await database.clearFailed(blog.id);
  await database.clearProgress(blog.id);

  await removeLiveClone(blog);
}

// Removes the live clone, the .git directory in the blog folder, which blogs
// made before Blot stopped committing in it have, then the applied commit and,
// with the owner's last git site, the token
async function removeLiveClone(blog) {
  await folder.remove(blog.id, "/.git");

  // A later connection starts its own history
  await database.removeApplied(blog.id);

  // Last, so a failed lookup leaves an unused token, not a repo
  await flushTokenIfUnused(blog.owner, blog.id);
}

module.exports = disconnect;
module.exports.flushTokenIfUnused = flushTokenIfUnused;
