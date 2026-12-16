const uploadRouter = require("../../upload_router");
const substack = require("./index");

module.exports = uploadRouter({
  slug: "substack",
  label: "Substack",
  extensions: [".zip"],
  run: (path, job) => substack(path, job.outputDirectory, job.status),
});
