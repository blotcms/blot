const uploadRouter = require("dashboard/site/import/upload_router");
const writeAs = require("./index");

module.exports = uploadRouter({
  slug: "write-as",
  label: "Write.as",
  extensions: [".json"],
  run: (path, job) => writeAs(path, job.outputDirectory, job.status),
});
