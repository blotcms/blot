const uploadRouter = require("dashboard/site/import/upload_router");
const substack = require("./index");

module.exports = uploadRouter({
  slug: "substack",
  label: "Substack",
  extensions: [".zip"],
  run: (path, job) => substack(path, job.outputDirectory, job.status),
});
