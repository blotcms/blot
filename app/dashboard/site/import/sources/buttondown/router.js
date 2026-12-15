const uploadRouter = require("dashboard/site/import/upload_router");
const buttondown = require("./index");

module.exports = uploadRouter({
  slug: "buttondown",
  label: "Buttondown",
  extensions: [".zip", ".csv", ".json"],
  run: (path, job) => buttondown(path, job.outputDirectory, job.status),
});
