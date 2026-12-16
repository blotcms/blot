const uploadRouter = require("../../upload_router");
const movableType = require("./index");

module.exports = uploadRouter({
  slug: "movable-type",
  label: "Movable Type",
  extensions: [".txt", ".zip"],
  run: (path, job) => movableType(path, job.outputDirectory, job.status),
});
