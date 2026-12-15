const uploadRouter = require("dashboard/site/import/upload_router");
const letterboxd = require("./index");

module.exports = uploadRouter({
  slug: "letterboxd",
  label: "Letterboxd",
  extensions: [".zip", ".csv"],
  run: (path, job) => letterboxd(path, job.outputDirectory, job.status),
});
