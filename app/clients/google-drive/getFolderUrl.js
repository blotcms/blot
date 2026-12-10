const database = require("./database");

// The blog's folder in Google Drive, or null before setup has made one
module.exports = async function getFolderUrl(blogID) {
  const account = await database.blog.get(blogID);

  if (!account || !account.folderId) return null;

  return (
    "https://drive.google.com/drive/folders/" +
    encodeURIComponent(account.folderId)
  );
};
