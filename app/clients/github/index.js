// Syncs a site with a folder in a GitHub repository through a GitHub App.
// See README.
module.exports = {
  display_name: "GitHub",
  description: "A code hosting platform built on Git",
  disconnect: require("./disconnect"),
  getHealth: require("./getHealth"),
  remove: require("./remove"),
  write: require("./write"),
  writeMany: require("./writeMany"),
  getFolderUrl: require("./getFolderUrl"),
  init: require("./init"),
  resync: require("./resync"),
  site_routes: require("./routes").site,
  dashboard_routes: require("./routes").dashboard,
};
