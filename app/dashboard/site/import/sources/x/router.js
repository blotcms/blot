const uploadRouter = require("dashboard/site/import/upload_router");
const x = require("./index");

module.exports = uploadRouter({
  slug: "x",
  label: "X",
  extensions: [".js", ".zip"],
  run: (path, job) => x(path, job.outputDirectory, job.status),
});
