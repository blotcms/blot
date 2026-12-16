const Blog = require("../../../models/blog");
const Sync = require("../../../sync");
const followUpSync = require("../../util/followUpSync");
const pull = require("./pull");
const database = require("../database");

// Takes a site's folder lock and brings its folder to the tip of its branch
// on GitHub (./pull.js). Rejects with sync's "Failed to acquire folder lock"
// when another sync holds the lock, which is what followUpSync waits for.
// full compares every file instead of only what changed since the last sync.
// Does nothing for a site that isn't on GitHub, has no repository yet, or is
// still in setup or its setup failed.
async function syncBlog(blogID, { full = false } = {}) {
  const blog = await Blog.get({ id: blogID });

  if (!blog || blog.client !== "github") return;

  // Setup's first copy decides which side's files win (setup/transfer.js),
  // so a push before it has finished, or after it failed and is waiting for
  // Try again, must not pull GitHub's over Blot's. The copy itself ends at
  // the branch's tip.
  const record = await database.get(blogID);
  if (record && (record.preparing || record.error === "SETUP_FAILED")) return;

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
    // Setup began while this sync waited for the lock: its copy ends at the
    // tip, and then syncs again (setup/transfer.js). Or the site lost access
    // (access.js) and waits to be reconnected.
    if (
      err &&
      [
        "GITHUB_NOT_CONNECTED",
        "GITHUB_SETUP_INCOMPLETE",
        "GITHUB_ACCESS_LOST",
      ].includes(err.code)
    )
      return;
    throw err;
  }
}

// Syncs a site now, or leaves a follow-up for any process to run once the
// sync that holds the lock has finished. Created here, when the webhook's
// routes load at startup, so setup polls it (followUpSync.startAll).
const followUps = followUpSync("github", (blogID) => syncBlog(blogID));

module.exports = syncBlog;
module.exports.followUps = followUps;
