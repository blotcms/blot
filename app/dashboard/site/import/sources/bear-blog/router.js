const uploadRouter = require("dashboard/site/import/upload_router");
const bearBlog = require("./index");

module.exports = uploadRouter({
  slug: "bear-blog",
  label: "Bear Blog",
  extensions: [".csv"],
  run: (path, job) => bearBlog(path, job.outputDirectory, job.status),
});
