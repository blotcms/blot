const { finished } = require("stream/promises");
const folder = require("../storage/folder");
const assets = require("../storage/assets");
const collect = require("./collect");

// The version of the export's layout. A reader refuses a newer one. Format 1
// is the zip Blot made before this module: blog.json, folder/, static/ and
// templates/<slug>/ with the template's raw metadata as package.json.
const FORMAT = 2;

const MANIFEST = "blot-export.json";

// The generated asset directories an export carries. The others
// (_thumbnails, _image_cache, _assets) are made again by rebuilding the
// folder, under the new blog's ID. These can't be: the avatar and template
// uploads exist nowhere else, and a bookmark screenshot taken again shows the
// page as it is now.
const ASSET_SCOPES = ["_avatars", "_template_assets", "_bookmark_screenshots"];

// A .git directory inside the folder can hold credentials in its config, and
// the bucket keeps it private for that reason, so it stays out
function isGitPath(relPath) {
  return relPath.split("/").includes(".git");
}

// { relPath, isDirectory } for everything below dir, depth first, a page of
// a directory at a time, each directory before its contents. A .git
// directory is skipped whole. A directory which vanishes mid-walk is skipped.
async function* walkFolder(blogID, dir) {
  let cursor = null;

  do {
    let page;

    try {
      page = await folder.list(blogID, dir, { cursor });
    } catch (err) {
      if (dir !== "/" && err instanceof folder.NotFoundError) return;
      throw err;
    }

    for (const entry of page.entries) {
      const relPath = (dir === "/" ? "" : dir) + "/" + entry.name;

      if (isGitPath(relPath)) continue;

      yield { relPath, isDirectory: !!entry.isDirectory };

      if (entry.isDirectory) yield* walkFolder(blogID, relPath);
    }

    cursor = page.cursor;
  } while (cursor);
}

function json(data) {
  return JSON.stringify(data, null, 2) + "\n";
}

function checkAborted(signal) {
  if (signal && signal.aborted) {
    const err = new Error("Export aborted");
    err.code = "ABORT_ERR";
    throw err;
  }
}

// Appends one stream and waits until the archive has read it, so only one
// file is open at a time
async function appendStream(archive, stream, name, signal) {
  const onAbort = () => stream.destroy(new Error("Export aborted"));

  if (signal) signal.addEventListener("abort", onAbort, { once: true });

  try {
    archive.append(stream, { name });
    await finished(stream);
  } finally {
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

// Writes the export of a blog into archive (an archiver zip), without
// finalizing it. Resolves to the manifest once every file is appended.
// Rejects if reading the blog fails or options.signal aborts.
//
// options.onProgress({ phase, files }) is called as files are added.
// options.data is what collect(blogID) resolved to, for a caller which read
// it first.
//
// The manifest is appended last, so a zip cut short by an error has none and
// a reader can tell it is incomplete.
async function write(blogID, archive, options = {}) {
  const signal = options.signal;
  const onProgress = options.onProgress || function () {};
  const data = options.data || (await collect(blogID));
  const counts = {
    entries: Object.keys(data.entries).length,
    redirects: data.redirects.length,
    notFound: data.notFound.log.length,
    templates: data.templates.length,
    assets: 0,
    files: 0,
    directories: 0,
  };

  checkAborted(signal);

  archive.append(json(data.settings), { name: "settings.json" });
  archive.append(json(data.redirects), { name: "redirects.json" });
  archive.append(json(data.notFound), { name: "404.json" });
  archive.append(json(data.entries), { name: "entries.json" });
  archive.append(
    json(
      data.templates.map(({ id, slug, name, description, localEditing }) => ({
        id,
        slug,
        name,
        description,
        localEditing,
      }))
    ),
    { name: "templates.json" }
  );

  for (const template of data.templates) {
    if (template.localEditing) continue;

    const base = "templates/" + template.slug + "/";

    archive.append(template.package + "\n", { name: base + "package.json" });

    for (const view of template.views)
      archive.append(view.content, { name: base + "views/" + view.name });
  }

  onProgress({ phase: "assets", files: 0 });

  for await (const relPath of assets.walk(blogID)) {
    checkAborted(signal);

    if (!ASSET_SCOPES.includes(relPath.split("/")[0])) continue;

    await appendStream(
      archive,
      assets.createReadStream(blogID, relPath),
      "assets/" + relPath,
      signal
    );

    counts.assets++;
    onProgress({ phase: "assets", files: counts.assets });
  }

  onProgress({ phase: "folder", files: 0 });

  for await (const { relPath, isDirectory } of walkFolder(blogID, "/")) {
    checkAborted(signal);

    const name = "folder" + relPath;

    // Every directory gets an entry, so empty ones come back too
    if (isDirectory) {
      archive.append("", { name: name + "/" });
      counts.directories++;
      continue;
    }

    await appendStream(
      archive,
      folder.createReadStream(blogID, relPath),
      name,
      signal
    );

    counts.files++;
    onProgress({ phase: "folder", files: counts.files });
  }

  const manifest = {
    format: FORMAT,
    exportedAt: Date.now(),
    blogID,
    handle: data.settings.handle,
    title: data.settings.title,
    counts,
  };

  archive.append(json(manifest), { name: MANIFEST });

  return manifest;
}

module.exports = {
  FORMAT,
  MANIFEST,
  ASSET_SCOPES,
  collect,
  isGitPath,
  write,
};
