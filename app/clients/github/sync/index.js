const Blog = require("models/blog");
const Sync = require("sync");
const followUpSync = require("clients/util/followUpSync");
const pull = require("./pull");

// Takes a site's folder lock and brings its folder to the tip of its branch
// on GitHub (./pull.js). Rejects with sync's "Failed to acquire folder lock"
// when another sync holds the lock, which is what followUpSync waits for.
// full compares every file instead of only what changed since the last sync.
// Does nothing for a site that isn't on GitHub or has no repository yet.
async function syncBlog(blogID, { full = false } = {}) {
  const blog = await Blog.get({ id: blogID });

  if (!blog || blog.client !== "github") return;

  try {
    await Sync(blogID, (folder) =>
      pull(blogID, {
        status: folder.status,
        log: folder.log,
        signal: folder.signal,
        queue: folder.queue,
        expect: folder.expect,
        full,
      })
    );
  } catch (err) {
    if (err && err.code === "GITHUB_NOT_CONNECTED") return;
    throw err;
  }
}

// Syncs a site now, or leaves a follow-up for any process to run once the
// sync that holds the lock has finished. Created here, when the webhook's
// routes load at startup, so setup polls it (followUpSync.startAll).
const followUps = followUpSync("github", (blogID) => syncBlog(blogID));

module.exports = syncBlog;
module.exports.followUps = followUps;
