var config = require("config");

module.exports = function (req, res) {
  res.locals.layout = "sitemap.html";
  res.locals.protocol = req.protocol;
  res.locals.host = config.host;
  res.locals.urls = [
    "/",
    "/templates",
    "/pricing",
    "/discover",
    "/discover/people",
    "/watch",
    "/how",
    "/how/files",
    "/how/metadata",
    "/how/math",
    "/how/sync",
    "/how/sub-folders",
    "/how/configure",
    "/how/configure/import",
    "/how/configure/domain",
    "/how/tools",
    "/developers",
    "/developers/get-started",
    "/developers/reference",
    "/about",
    "/updates",
    "/source-code",
    "/questions",
    "/contact",
    "/status",
    "/privacy",
    "/terms",
    "/sites/sign-up",
    "/sites/log-in",
  ].map((i) => {
    return {
      url: config.protocol + config.host + i,
    };
  });
  res.setHeader("Content-Type", "text/xml");
  res.render("sitemap");
};
