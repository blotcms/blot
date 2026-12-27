const client = require("../client");
const create = require("./create");
const drop = require("./drop");
const getMetadata = require("./getMetadata");
const key = require("./key");
const setMetadata = require("./setMetadata");
const writeToFolder = require("./writeToFolder");
const makeID = require("./util/makeID");

// Puts a template kept in the blog's folder back to the SITE template it was
// made from, and writes that one's files over those in the folder. Template
// files the original doesn't have are removed, since the next sync would read
// them back in. The caller holds the folder lock (withFolderLock).
module.exports = async function resetInFolder(blogID, templateID) {
  const { slug, errors } = await getMetadata(templateID);
  const originalSlug = templateID.split(":").slice(1).join(":");
  const originalID = "SITE:" + originalSlug;
  const original = await getMetadata(originalID);

  // Checked before anything is deleted
  if (makeID(blogID, originalSlug) !== templateID)
    throw new Error("Cannot recreate template " + templateID);

  // A file with a mistake in it has an error in place of a view
  const files = (await client.sMembers(key.allViews(templateID))).concat(
    Object.keys(errors || {})
  );

  await drop.byID(blogID, templateID);
  await create(blogID, originalSlug, {
    slug, // names the folder, whose case can differ from the ID's
    cloneFrom: originalID,
    localEditing: true,
  });
  await setMetadata(templateID, { name: original.name });
  await writeToFolder(blogID, templateID, { remove: files });
};
