const blogExport = require("export");
const { safeName } = require("export/collect");
const { ArchiveError } = require("./archive");

// Reads what a restore needs from an export, whatever its format, into one
// shape:
//
//   { format, sourceBlogID, settings, redirects: [{ from, to }],
//     notFound: { log: [{ url, at }], ignored: [url] },
//     entries: { <path>: { guid, created, updated, contentHash, formerURLs } },
//     templates: [{ id, slug, name, description, localEditing, package,
//                   views: [{ name, entry }] }],
//     assets: [{ relPath, entry }],
//     folder: [{ relPath, entry, isDirectory }],
//     lost: [what this format can't restore] }
//
// entry is the name of the file in the archive. Anything of the wrong shape
// is left out rather than trusted: the archive came from a person's upload.

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function strings(list) {
  return Array.isArray(list)
    ? list.filter((item) => typeof item === "string")
    : [];
}

function cleanRedirects(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(
      (item) =>
        isObject(item) &&
        typeof item.from === "string" &&
        typeof item.to === "string" &&
        item.from
    )
    .map(({ from, to }) => ({ from, to }));
}

function cleanNotFound(data) {
  data = isObject(data) ? data : {};

  const log = Array.isArray(data.log)
    ? data.log
        .filter(
          (item) =>
            isObject(item) &&
            typeof item.url === "string" &&
            Number.isFinite(item.at)
        )
        .map(({ url, at }) => ({ url, at }))
    : [];

  return { log, ignored: strings(data.ignored) };
}

function cleanEntries(data) {
  const result = {};

  if (!isObject(data)) return result;

  for (const path of Object.keys(data)) {
    const entry = data[path];

    if (!isObject(entry) || !path.startsWith("/")) continue;

    result[path] = {
      guid: typeof entry.guid === "string" ? entry.guid : undefined,
      created: Number.isFinite(entry.created) ? entry.created : undefined,
      updated: Number.isFinite(entry.updated) ? entry.updated : undefined,
      contentHash:
        typeof entry.contentHash === "string" ? entry.contentHash : undefined,
      formerURLs: strings(entry.formerURLs).filter((url) =>
        url.startsWith("/")
      ),
    };
  }

  return result;
}

// The folder's files and directories, under prefix ("folder/"), as paths
// relative to the blog folder, without .git directories
function folderEntries(archive, prefix) {
  const result = [];

  for (const entry of archive.names(prefix)) {
    const isDirectory = entry.endsWith("/");
    const relPath = "/" + entry.slice(prefix.length).replace(/\/$/, "");

    if (relPath === "/" || blogExport.isGitPath(relPath)) continue;

    result.push({ relPath, entry, isDirectory });
  }

  return result;
}

// The generated assets under prefix which an export carries
function assetEntries(archive, prefix) {
  return archive
    .names(prefix)
    .filter((entry) => !entry.endsWith("/"))
    .map((entry) => ({ relPath: entry.slice(prefix.length), entry }))
    .filter(({ relPath }) =>
      blogExport.ASSET_SCOPES.includes(relPath.split("/")[0])
    );
}

async function format2(archive, manifest) {
  if (manifest.format > blogExport.FORMAT)
    throw new ArchiveError(
      "This export was made by a newer version of Blot than this one"
    );

  const settings = await archive.json("settings.json", {});
  const list = await archive.json("templates.json", []);
  const templates = [];

  for (const item of Array.isArray(list) ? list : []) {
    if (!isObject(item) || !safeName(item.slug)) continue;

    const template = {
      id: typeof item.id === "string" ? item.id : "",
      slug: item.slug,
      name: typeof item.name === "string" && item.name ? item.name : item.slug,
      description: typeof item.description === "string" ? item.description : "",
      localEditing: item.localEditing === true,
      package: {},
      views: [],
    };

    if (!template.localEditing) {
      const base = "templates/" + item.slug + "/";
      const pkg = await archive.json(base + "package.json", {});

      template.package = isObject(pkg) ? pkg : {};
      template.views = archive
        .names(base + "views/")
        .map((entry) => ({
          name: entry.slice((base + "views/").length),
          entry,
        }))
        .filter(({ name }) => safeName(name));
    }

    templates.push(template);
  }

  return {
    format: manifest.format,
    sourceBlogID:
      typeof manifest.blogID === "string" ? manifest.blogID : undefined,
    settings: isObject(settings) ? settings : {},
    redirects: cleanRedirects(await archive.json("redirects.json", [])),
    notFound: cleanNotFound(await archive.json("404.json", {})),
    entries: cleanEntries(await archive.json("entries.json", {})),
    templates,
    assets: assetEntries(archive, "assets/"),
    folder: folderEntries(archive, "folder/"),
    lost: [],
  };
}

// Resolves to the export's contents, or rejects with an ArchiveError when the
// archive isn't an export Blot can restore
async function read(archive) {
  if (archive.has(blogExport.MANIFEST)) {
    const manifest = await archive.json(blogExport.MANIFEST, null);

    if (!isObject(manifest) || !Number.isInteger(manifest.format))
      throw new ArchiveError("This export's manifest can't be read");

    return format2(archive, manifest);
  }

  throw new ArchiveError(
    "This isn't a Blot export. It may have been cut short while downloading."
  );
}

module.exports = {
  read,
  cleanRedirects,
  cleanNotFound,
  folderEntries,
  assetEntries,
  isObject,
};
