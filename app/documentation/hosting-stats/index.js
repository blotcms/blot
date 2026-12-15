// Hands the hosting guide (views/how/configure/hosting.html) its uptime and
// response-time figures, built from updown.io by ./build.js into
// ./stats.json. Until that file exists the page shows no figures.
const fs = require("fs");
const { join } = require("path");

let stats = null;

try {
  stats = JSON.parse(fs.readFileSync(join(__dirname, "stats.json"), "utf-8"));
} catch (err) {
  if (err.code !== "ENOENT") throw err;
}

module.exports = function (req, res, next) {
  res.locals.hostingStats = stats;
  next();
};
