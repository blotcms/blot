const fs = require("fs-extra");
const { join } = require("path");
const folderRoot = require("dashboard/site/template/load/util/folder-root");

// Where an import's files go (#3189): { type: "zip" }, a ZIP to download, or
// { type: "folder", path }, a folder inside the site's folder (made if it
// isn't there, merged into if it is). The ZIP is made either way. Saved in
// the import's directory as destination.json.

const FILE = "destination.json";

// Folders whose files would build as nothing, or as something else than the
// import meant, wherever in the path they are:
//   _name and .name    ignored by the build (isPublic in sync/update/set.js)
//   name+              a folder post: the whole import would be one post
//   name. and "name "  Dropbox and Windows refuse a name ending so
// and at the root: /public (served as files, never built) and /Templates.
function refusal(path) {
  const segments = path.split("/").filter(Boolean);

  for (const segment of segments) {
    if (segment.startsWith("_") || segment.startsWith("."))
      return "A folder starting with _ or . is ignored, so its files would not be published";
    if (segment.endsWith("+"))
      return "A folder ending with + makes one post of everything inside it";
    if (/[. ]$/.test(segment))
      return "A folder name can't end with a dot or a space";
  }

  const top = (segments[0] || "").toLowerCase();

  if (top === "templates") return "The Templates folder is for templates";
  if (top === "public")
    return "Files in the Public folder are not published as posts";

  return null;
}

// What the person sees beside a folder that is allowed but changes what the
// import's files become
function note(path) {
  const lower = path.toLowerCase();
  if (lower.split("/").includes("drafts"))
    return "Everything in a Drafts folder is a draft, with a preview file beside each.";
  if (/^\/pages?(\/|$)/.test(lower))
    return "Everything in the Pages folder is a page.";
  return null;
}

// From the import form's fields: destination ("zip" or "folder") and folder.
// Throws an Error with a message for the person when the folder is refused.
function parse(body) {
  if (!body || body.destination !== "folder") return { type: "zip" };

  const typed = typeof body.folder === "string" ? body.folder : "";
  const path = folderRoot.normalize(typed.trim() ? typed : "/");

  if (path === null) throw new Error("A folder can't contain ..");

  const refused = refusal(path);

  if (refused) throw new Error(refused);

  return { type: "folder", path };
}

async function save(importDirectory, destination) {
  await fs.outputJson(join(importDirectory, FILE), destination);
}

async function read(importDirectory) {
  try {
    const destination = await fs.readJson(join(importDirectory, FILE));
    if (destination && destination.type === "folder") return destination;
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  return { type: "zip" };
}

module.exports = { parse, save, read, refusal, note };
