const uploadRouter = require("dashboard/site/import/upload_router");
const instagram = require("./index");

// Instagram's exports are big and come in several zips, so they are uploaded
// in pieces (large)
module.exports = uploadRouter({
  slug: "instagram",
  label: "Instagram",
  extensions: [".zip"],
  large: true,
  run: (archives, job) => instagram(archives, job.outputDirectory, job.status),
});
