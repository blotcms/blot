const validName = require("./validName");

// A site's title as a folder name OneDrive accepts
module.exports = function titleToFolder(title) {
  let folder = Array.from(String(title || ""))
    .filter((char) => char.charCodeAt(0) >= 32)
    .join("")
    .replace(/["*:<>?\\|/]/g, "")
    .trim();

  // No trailing dots or spaces
  folder = folder.replace(/[. ]+$/, "");

  return validName(folder) ? folder : "Untitled";
};
