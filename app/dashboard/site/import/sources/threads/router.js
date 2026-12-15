const uploadRouter = require("dashboard/site/import/upload_router");
const threads = require("./index");

// Meta's exports are big and come in several zips, so they are uploaded in
// pieces (large)
module.exports = uploadRouter({
  slug: "threads",
  label: "Threads",
  extensions: [".zip"],
  large: true,
  run: (archives, job) => threads(archives, job.outputDirectory, job.status),
});
