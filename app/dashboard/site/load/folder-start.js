const clients = require("clients");

// What each client's tile says under its name, in the order they appear
const TILES = [
  { name: "dropbox", description: "Write in any app that saves to Dropbox" },
  {
    name: "google-drive",
    description: "Write in Google Docs, or any app that saves to Drive",
  },
  { name: "icloud", description: "Write on your Mac, iPhone or iPad" },
  { name: "git", description: "Push posts from a repository" },
];

// A site with no sync and nothing in its folder: its overview offers the
// ways to fill the folder in place of "Folder is empty" (folder-start.html).
// The tiles go once a client is chosen or a file arrives.
module.exports = function (req, res, next) {
  if (req.blog.client) return next();

  res.locals.folderStart = {
    clients: TILES.filter((tile) => clients[tile.name]).map((tile) => ({
      ...tile,
      display_name: clients[tile.name].display_name,
    })),
  };

  next();
};
