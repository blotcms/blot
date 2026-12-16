const Blog = require("../../models/blog");
const followUpSync = require("../util/followUpSync");

// Syncs a site when a notification or the poller says its OneDrive changed,
// or leaves a follow-up for any process to run once a sync already running
// has finished
module.exports = followUpSync("onedrive", async function (blogID) {
  const blog = await Blog.get({ id: blogID });
  if (!blog) return;

  await require("./sync")(blogID);
});
