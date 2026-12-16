const drafts = require("../drafts");
const previewPath = drafts.previewPath;
const Blog = require("../../../models/blog");
const blogFolder = require("../../../clients/folder");

// Callers that do not wait for this (the old callback was optional) must
// catch its rejection themselves.
module.exports = async function remove(blogID, path) {
  const blog = await Blog.get({ id: blogID });

  if (!blog.client) return;

  await blogFolder.remove(blog, previewPath(path));
};
