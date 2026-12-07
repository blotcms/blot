const clients = require("clients");

// The "Open in Dropbox" (Google Drive, iCloud) link beside "Folder" in the
// folder box's top row (folder/folder-toolbar.html): the client's own web
// page for the site's folder. Git has no such page, so its sites get none,
// and a failed read just leaves the link out.
//
// The Local client (development only) gets "Open in Finder" instead, which
// asks the development server to reveal the source directory on this
// computer (/sync/open in ../client.js) and comes back to this page.
module.exports = async function loadFolderUrl(req, res, next) {
  const client = req.blog.client && clients[req.blog.client];

  if (req.blog.client === "local" && client) {
    const back = encodeURIComponent(req.originalUrl);
    res.locals.openFolder = {
      url: res.locals.dashboardBase + "/sync/open?return=" + back,
      name: "Finder",
      local: true,
    };
  } else if (client && typeof client.getFolderUrl === "function") {
    try {
      const url = await client.getFolderUrl(req.blog.id);
      if (url) res.locals.openFolder = { url, name: client.display_name };
    } catch (e) {
      console.error("getFolderUrl failed for", req.blog.id, e);
    }
  }

  next();
};
