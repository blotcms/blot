const uploadRouter = require("dashboard/site/import/upload_router");
const x = require("./index");

// X's archives are big because of their photos and videos, so they are
// uploaded in pieces (large)
module.exports = uploadRouter({
  slug: "x",
  label: "X",
  extensions: [".zip"],
  large: true,
  run: (archives, job) => x(archives, job.outputDirectory, job.status),
});
