const joinpath = require("path").join;
const folder = require("../../storage/folder");
const blogFolder = require("../../clients/folder");
const determineTemplateFolder = require("./determineTemplateFolder");
const shouldIgnoreFile = require("../../clients/util/shouldIgnoreFile");
const getMetadata = require("./getMetadata");
const makeID = require("./util/makeID");
const writeToFolder = require("./writeToFolder");

const PACKAGE = "package.json";

// Resolves with modifiedSlugs. When some packages couldn't be updated it
// rejects with an aggregate error (err.errors), whose err.modifiedSlugs
// still lists the ones that were.
async function removeEnabledFromAllTemplates(blogID) {
  const folderName = await determineTemplateFolder(blogID);
  let listing;

  try {
    listing = await folder.listNames(blogID, folderName);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return [];
    throw err;
  }

  const errors = [];
  const modifiedSlugs = [];

  // Only directories hold templates (listings leave out symbolic links)
  const entries = listing
    .filter(function (entry) {
      return entry.isDirectory;
    })
    .map(function (entry) {
      return entry.name;
    });

  for (const entry of entries) {
    if (!entry || entry[0] === "." || shouldIgnoreFile(entry)) continue;

    const packagePath = joinpath(folderName, entry, PACKAGE);
    let buffer;

    try {
      buffer = await folder.read(blogID, packagePath);
    } catch (err) {
      if (err.code !== "ENOENT") errors.push(err);
      continue;
    }

    let data;

    try {
      data = JSON.parse(buffer.toString("utf-8"));
    } catch (parseErr) {
      errors.push(parseErr);
      continue;
    }

    if (!data || data.enabled !== true) continue;

    data.enabled = false;
    const updated = JSON.stringify(data, null, 2);

    // Through the client, so the provider gets the change too
    try {
      await blogFolder.write(blogID, packagePath, updated);
    } catch (err) {
      errors.push(err);
      continue;
    }

    modifiedSlugs.push(entry);

    // Check if this template is locally-edited and write it back to the folder
    const templateID = makeID(blogID, entry);
    const metadata = await getMetadata(templateID).catch(function () {});

    if (!metadata || !metadata.localEditing) continue;

    try {
      await writeToFolder(blogID, templateID);
    } catch (writeErr) {
      console.warn(
        "Failed to write modified template to folder",
        blogID,
        templateID,
        writeErr
      );
    }
  }

  if (errors.length) {
    const aggregate = new Error(
      "Failed to update one or more template packages."
    );
    aggregate.errors = errors;
    aggregate.modifiedSlugs = modifiedSlugs;
    throw aggregate;
  }

  return modifiedSlugs;
}

module.exports = removeEnabledFromAllTemplates;
