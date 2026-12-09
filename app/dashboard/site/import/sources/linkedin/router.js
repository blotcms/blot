const uploadRouter = require("dashboard/site/import/upload_router");
const linkedin = require("./index");

module.exports = uploadRouter({
  slug: "linkedin",
  label: "LinkedIn",
  extensions: [".zip"],
  run: (path, job) => linkedin(path, job.outputDirectory, job.status),
});
