const uploadRouter = require("dashboard/site/import/upload_router");
const dayOne = require("./index");

// A journal's photos are in the export, so it can be big: it is uploaded in
// pieces (large)
module.exports = uploadRouter({
  slug: "day-one",
  label: "Day One",
  extensions: [".zip"],
  large: true,
  run: (archives, job) => dayOne(archives, job.outputDirectory, job.status),
});
