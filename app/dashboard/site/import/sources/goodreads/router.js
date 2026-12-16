const uploadRouter = require("../../upload_router");
const goodreads = require("./index");

module.exports = uploadRouter({
  slug: "goodreads",
  label: "Goodreads",
  extensions: [".csv"],
  run: (path, job) => goodreads(path, job.outputDirectory, job.status),
});
