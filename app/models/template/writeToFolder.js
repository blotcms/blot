const joinpath = require("path").join;
const isOwner = require("./isOwner");
const getAllViews = require("./getAllViews");
const folder = require("../../storage/folder"); // reads only
const blogFolder = require("../../clients/folder");
const generatePackage = require("./package").generate;
const determineTemplateFolder = require("./determineTemplateFolder");
const withFolderLock = require("./withFolderLock");
const PACKAGE = "package.json";
const shouldIgnoreFile = require("../../clients/util/shouldIgnoreFile");
const fs = require("fs-extra");
const tempDir = require("../../helper/tempDir")();
const { randomUUID } = require("crypto");

// options.remove names views which were deleted or renamed, whose files go. Any
// other file without a view is left where it is: images, fonts and files which
// are too large or aren't text are never views, and one a sync hasn't read yet
// has none so far.
async function writeToFolderUnlocked(blogID, templateID, options = {}) {
  const owner = await isOwner(blogID, templateID);

  if (!owner) throw badPermission(blogID, templateID);

  const result = await getAllViews(templateID);
  const views = result.views;
  const metadata = result.metadata;

  if (!views || !metadata) throw noTemplate(blogID, templateID);

  const folderName = await determineTemplateFolder(blogID);
  const dir = joinpath(folderName, metadata.slug);

  await writeTemplateContents(blogID, dir, metadata, views, options);
}

// Whether the file needs writing: not ignored, and different from the copy
// in the folder
async function needsWrite(blogID, path, content) {
  if (shouldIgnoreFile(path)) {
    // Silently skip ignored files to avoid breaking legacy templates
    // that may have ignored files in their stored views
    return false;
  }

  try {
    const existing = await folder.read(blogID, path);
    return existing.toString("utf-8") !== content;
  } catch (err) {
    // Missing or unreadable
    return true;
  }
}

// Writes the changed files through the blog's client, which also writes
// Blot's copy of the folder. A client that takes many files as one change
// (GitHub, Git) gets them all at once, so a template moved into the folder
// is one commit rather than one per file; the files go through a scratch
// directory, since writeMany reads them from disk. Other clients get them
// one at a time.
async function writeChanges(blogID, changes, slug) {
  if (!changes.length) return;

  const blog =
    changes.length > 1 && (await require("../blog").get({ id: blogID }));

  if (!blog || !blogFolder.writesAtOnce(blog)) {
    for (const change of changes)
      await blogFolder.write(blogID, change.path, change.content);
    return;
  }

  const scratch = joinpath(tempDir, "template-write", randomUUID());

  try {
    const files = [];

    for (let i = 0; i < changes.length; i++) {
      const sourcePath = joinpath(scratch, String(i));
      await fs.outputFile(sourcePath, changes[i].content);
      files.push({ path: changes[i].path, sourcePath: sourcePath });
    }

    await blogFolder.writeMany(blog, files, {
      message: "Update the " + slug + " template",
    });
  } finally {
    await fs.remove(scratch);
  }
}

async function writeTemplateContents(blogID, dir, metadata, views, options) {
  const files = [
    {
      path: joinpath(dir, PACKAGE),
      content: generatePackage(blogID, metadata, views),
    },
  ];
  const names = [PACKAGE];

  for (const name of Object.keys(views)) {
    const view = views[name];

    // An empty view is written too, so emptying one empties its file
    if (!view || !view.name || typeof view.content !== "string") continue;

    files.push({ path: joinpath(dir, view.name), content: view.content });
    names.push(view.name);
  }

  const removed = (options.remove || []).filter(
    (name) => !names.includes(name) && !/[\\/]/.test(name)
  );

  // Before the writes for a rename that only changes case: most clients take
  // both names for one file, so removing the old one last removes the new one
  const lowerCased = names.map((name) => name.toLowerCase());
  const sameFile = (name) => lowerCased.includes(name.toLowerCase());

  await removeFiles(blogID, dir, removed.filter(sameFile));

  const changes = [];

  for (const file of files) {
    if (await needsWrite(blogID, file.path, file.content)) changes.push(file);
  }

  await writeChanges(blogID, changes, metadata.slug);
  await removeFiles(
    blogID,
    dir,
    removed.filter((name) => !sameFile(name))
  );
}

async function removeFiles(blogID, dir, names) {
  for (const name of names) {
    const path = joinpath(dir, name);

    if (shouldIgnoreFile(path) || !(await folder.exists(blogID, path)))
      continue;

    // The client's remove also removes Blot's copy
    try {
      await blogFolder.remove(blogID, path);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }
}

function badPermission(blogID, templateID) {
  return new Error("No permission for " + blogID + " to write " + templateID);
}

function noTemplate(blogID, templateID) {
  return new Error("No template for " + blogID + " and " + templateID);
}

module.exports = withFolderLock(writeToFolderUnlocked);
