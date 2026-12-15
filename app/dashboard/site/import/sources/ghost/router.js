const uploadRouter = require("dashboard/site/import/upload_router");
const ghost = require("./index");

module.exports = uploadRouter({
  slug: "ghost",
  label: "Ghost",
  extensions: [".json"],
  options: (body) => ({ siteURL: ghost.parse.parseSiteURL(body.siteURL) }),
  run: (path, job, options) =>
    ghost(path, job.outputDirectory, job.status, options),
});
