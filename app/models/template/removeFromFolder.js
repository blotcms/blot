const joinpath = require("path").join;
const isOwner = require("./isOwner");
const blogFolder = require("../../clients/folder");
const getAllViews = require("./getAllViews");
const determineTemplateFolder = require("./determineTemplateFolder");
const withFolderLock = require("./withFolderLock");

async function removeFromFolderUnlocked(blogID, templateID) {
  const owner = await isOwner(blogID, templateID);

  if (!owner) return;

  const result = await getAllViews(templateID);
  const views = result.views;
  const metadata = result.metadata;

  if (!views || !metadata || !metadata.localEditing) return;

  const folderName = await determineTemplateFolder(blogID);
  const dir = joinpath(folderName, metadata.slug);

  return blogFolder.remove(blogID, dir);
}

module.exports = withFolderLock(removeFromFolderUnlocked);
