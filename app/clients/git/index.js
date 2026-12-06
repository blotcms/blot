module.exports = {
  display_name: "Git",
  description: "An open-source version control system",
  init: require("./init"),
  remove: require("./remove"),
  write: require("./write"),
  // Optional for a client: many files from disk as one change
  writeMany: require("./writeMany"),
  disconnect: require("./disconnect"),
  dashboard_routes: require("./routes").dashboard,
  site_routes: require("./routes").site,
};
