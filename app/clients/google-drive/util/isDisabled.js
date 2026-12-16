const Blog = require("../../../models/blog");

// Whether the blog is disabled (its account closed or overdue). A disabled
// blog can still have a Google Drive account, and syncing it fails with
// "Cannot sync blog" (sync/index.js), so the change sources leave it alone
// quietly instead of starting a sync and a follow-up that retry for nothing.
module.exports = async function isDisabled(blogID) {
  const blog = await Blog.get({ id: blogID });
  return Boolean(blog && blog.isDisabled);
};
