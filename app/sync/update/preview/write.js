const drafts = require("../drafts");
const previewPath = drafts.previewPath;
const Blog = require("../../../models/blog");
const blogFolder = require("../../../clients/folder");

// Callers that do not wait for this (the old callback was optional) must
// catch its rejection themselves.
module.exports = async function write(blogID, path) {
  const blog = await Blog.get({ id: blogID });

  const preview_path = previewPath(path);

  const contents = await drafts.previewFile(blog.handle, path);

  // A blog with no client is written directly, which helps
  // in writing tests for client-less blogs
  await blogFolder.write(blog, preview_path, contents);
};
