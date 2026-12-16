const uploadRouter = require("../../upload_router");
const letterboxd = require("./index");

module.exports = uploadRouter({
  slug: "letterboxd",
  label: "Letterboxd",
  extensions: [".zip", ".csv"],
  run: (path, job) => letterboxd(path, job.outputDirectory, job.status),
});
