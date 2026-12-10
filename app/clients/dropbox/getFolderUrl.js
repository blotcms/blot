const { join } = require("path");
const database = require("./database");

// The blog's folder in the Dropbox web app, or null before setup has chosen
// one. The same path the client's dashboard page links to
// (routes/dashboard.js): under Apps/Blot unless the account has full access.
module.exports = async function getFolderUrl(blogID) {
  const account = await database.get(blogID);

  if (!account || typeof account.folder !== "string") return null;

  const folder = account.full_access
    ? account.folder
    : join("Apps", "Blot", account.folder);

  const segments = folder.split("/").filter(Boolean);

  return (
    "https://www.dropbox.com/home" +
    (segments.length ? "/" + segments.map(encodeURIComponent).join("/") : "")
  );
};
