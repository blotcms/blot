const uploadRouter = require("dashboard/site/import/upload_router");
const instagram = require("./index");

module.exports = uploadRouter({
  slug: "instagram",
  label: "Instagram",
  extensions: [".zip"],
  run: (path, job) => instagram(path, job.outputDirectory, job.status),
});
