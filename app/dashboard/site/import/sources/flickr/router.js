const uploadRouter = require("dashboard/site/import/upload_router");
const flickr = require("./index");

// Flickr's export is an account zip and several zips of photos, so the zips
// are uploaded in pieces (large)
module.exports = uploadRouter({
  slug: "flickr",
  label: "Flickr",
  extensions: [".zip"],
  large: true,
  run: (archives, job) => flickr(archives, job.outputDirectory, job.status),
});
