const uploadRouter = require("dashboard/site/import/upload_router");
const devTo = require("./index");

module.exports = uploadRouter({
  slug: "dev-to",
  label: "DEV",
  extensions: [".zip", ".json"],
  run: (path, job) => devTo(path, job.outputDirectory, job.status),
});
