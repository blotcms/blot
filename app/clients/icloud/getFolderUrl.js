const database = require("./database");
const isValidSharingLink = require("./util/isValidSharingLink");

// The blog's folder in iCloud Drive on the web: the sharing link the folder
// was connected with, once setup has finished. Sites connected before setup
// asked for the link get iCloud Drive itself.
module.exports = async function getFolderUrl(blogID) {
  const account = await database.get(blogID);

  if (!account || account.setupComplete !== true) return null;

  if (
    typeof account.sharingLink === "string" &&
    isValidSharingLink(account.sharingLink)
  ) {
    return account.sharingLink;
  }

  return "https://www.icloud.com/iclouddrive/";
};
