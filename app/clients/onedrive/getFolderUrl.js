const database = require("./database");

// The site's folder in OneDrive on the web, or null before setup has made it
module.exports = async function getFolderUrl(blogID) {
  const account = await database.get(blogID);

  return (account && account.folder_url) || null;
};
