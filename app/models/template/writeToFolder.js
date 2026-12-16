var joinpath = require("path").join;
var sep = require("path").sep;
var isOwner = require("./isOwner");
var getAllViews = require("./getAllViews");
var folder = require("../../storage/folder"); // reads only
var blogFolder = require("../../clients/folder");
var generatePackage = require("./package").generate;
var determineTemplateFolder = require("./determineTemplateFolder");
var withFolderLock = require("./withFolderLock");
var PACKAGE = "package.json";
const shouldIgnoreFile = require("../../clients/util/shouldIgnoreFile");
const fs = require("fs-extra");
const tempDir = require("../../helper/tempDir")();
const { randomUUID } = require("crypto");

async function writeToFolderUnlocked(blogID, templateID) {
  var owner = await isOwner(blogID, templateID);

  if (!owner) throw badPermission(blogID, templateID);

  var result = await getAllViews(templateID);
  var views = result.views;
  var metadata = result.metadata;

  if (!views || !metadata) throw noTemplate(blogID, templateID);

  var folderName = await determineTemplateFolder(blogID);
  var dir = joinpath(folderName, metadata.slug);
  var shouldCompareWrites = true;
  var existingFiles = await listLocalFiles(blogID, dir);

  await writeTemplateContents(blogID, dir, metadata, views, {
    compare: shouldCompareWrites,
    existingFiles: existingFiles,
    slug: metadata.slug,
  });
}

// Whether the file needs writing: not ignored, and different from the copy
// in the folder when compare is set
async function needsWrite(blogID, path, content, compare) {
  if (shouldIgnoreFile(path)) {
    // Silently skip ignored files to avoid breaking legacy templates
    // that may have ignored files in their stored views
    return false;
  }

  if (compare) {
    var existing;
    var unreadable = false;

    try {
      existing = await folder.read(blogID, path);
    } catch (err) {
      unreadable = true;
    }

    if (!unreadable && existing.toString("utf-8") === content) return false;
  }

  return true;
}

// Writes the changed files through the blog's client, which also writes
// Blot's copy of the folder. A client that takes many files as one change
// (GitHub, Git) gets them all at once, so a template moved into the folder
// is one commit rather than one per file; the files go through a scratch
// directory, since writeMany reads them from disk. Other clients get them
// one at a time.
async function writeChanges(blogID, changes, slug) {
  if (!changes.length) return;

  var blog =
    changes.length > 1 && (await require("../blog").get({ id: blogID }));

  if (!blog || !blogFolder.writesAtOnce(blog)) {
    for (var change of changes)
      await blogFolder.write(blogID, change.path, change.content);
    return;
  }

  var scratch = joinpath(tempDir, "template-write", randomUUID());

  try {
    var files = [];

    for (var i = 0; i < changes.length; i++) {
      var sourcePath = joinpath(scratch, String(i));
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
  options = options || {};

  var compare = options.compare !== false;
  var existingFiles = Array.isArray(options.existingFiles)
    ? options.existingFiles.map(normalizePath)
    : null;
  var written = existingFiles ? new Set([normalizePath(PACKAGE)]) : null;

  var files = [
    {
      path: joinpath(dir, PACKAGE),
      content: generatePackage(blogID, metadata, views),
    },
  ];

  for (var name of Object.keys(views)) {
    var view = views[name];

    if (!view || !view.name || !view.content) continue;

    files.push({ path: joinpath(dir, view.name), content: view.content });

    if (written) written.add(normalizePath(view.name));
  }

  var changes = [];

  for (var file of files) {
    if (await needsWrite(blogID, file.path, file.content, compare))
      changes.push(file);
  }

  await writeChanges(blogID, changes, options.slug || metadata.slug);

  if (written) {
    await removeOrphanedFiles(blogID, dir, existingFiles, written);
  }
}

async function listLocalFiles(blogID, dir) {
  var entries;

  try {
    entries = await folder.listNames(blogID, dir);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return [];
    throw err;
  }

  // Only the files directly inside the template's folder count. A view's
  // name can't hold a backslash, so a file with one is never an orphan.
  return entries
    .filter(function (entry) {
      return (
        !entry.isDirectory &&
        !/\\/.test(entry.name) &&
        !shouldIgnoreFile(entry.name)
      );
    })
    .map(function (entry) {
      return normalizePath(entry.name);
    });
}

async function removeOrphanedFiles(blogID, dir, existingFiles, written) {
  var toRemove = existingFiles.filter(function (file) {
    return !written.has(normalizePath(file));
  });

  for (var file of toRemove) {
    var relativePath = joinpath(dir, file);

    // The client's remove also removes Blot's copy
    try {
      await blogFolder.remove(blogID, relativePath);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }
}

function normalizePath(path) {
  return typeof path === "string" ? path.split(sep).join("/") : path;
}

function badPermission(blogID, templateID) {
  return new Error("No permission for " + blogID + " to write " + templateID);
}

function noTemplate(blogID, templateID) {
  return new Error("No template for " + blogID + " and " + templateID);
}

module.exports = withFolderLock(writeToFolderUnlocked);
