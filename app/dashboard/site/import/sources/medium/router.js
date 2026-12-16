const uploadRouter = require("../../upload_router");
const medium = require("./index");

module.exports = uploadRouter({
  slug: "medium",
  label: "Medium",
  extensions: [".zip"],
  run: (path, job) => medium(path, job.outputDirectory, job.status),
});
