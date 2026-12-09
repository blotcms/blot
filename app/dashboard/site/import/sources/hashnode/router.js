const uploadRouter = require("dashboard/site/import/upload_router");
const hashnode = require("./index");

module.exports = uploadRouter({
  slug: "hashnode",
  label: "Hashnode",
  extensions: [".json"],
  run: (path, job) => hashnode(path, job.outputDirectory, job.status),
});
