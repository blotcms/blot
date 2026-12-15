const uploadRouter = require("dashboard/site/import/upload_router");
const tumblrExport = require("./index");

// A Tumblr export has every image of the blog in it, so it can be big and
// come in several zips: it is uploaded in pieces (large)
module.exports = uploadRouter({
  slug: "tumblr-export",
  label: "Tumblr export",
  extensions: [".zip"],
  large: true,
  run: (archives, job) =>
    tumblrExport(archives, job.outputDirectory, job.status),
});
