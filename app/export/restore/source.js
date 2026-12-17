const blogExport = require("..");
const { safeName } = require("../collect");
const { ArchiveError } = require("./archive");

// Reads what a restore needs from an export, whatever its format, into one
// shape:
//
//   { format, sourceBlogID, settings, redirects: [{ from, to }],
//     notFound: { log: [{ url, at }], ignored: [url] },
//     entries: { <path>: { guid, created, updated, contentHash, url, formerURLs } },
//     templates: [{ id, slug, name, description, localEditing, package,
//                   views: [{ name, entry }], urlsFrom }],
//     assets: [{ relPath, entry }],
//     folder: [{ relPath, entry, isDirectory }],
//     lost: [what this format can't restore] }
//
// urlsFrom names a site template whose views' URLs stand in for ones the
// export doesn't have (format 1).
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
      url:
        typeof entry.url === "string" && entry.url.startsWith("/")
          ? entry.url
          : undefined,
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

// The zip Blot made before format 2: blog.json (the blog as the dashboard
// had it), folder/ (files only, .git directories included), static/ (every
// generated asset) and templates/<slug>/ with each view's content beside the
// template's raw metadata as package.json. It has no redirects, 404s or
// entry dates, and no view URLs: those are taken from the site template a
// template was cloned from, where there is one.
async function format1(archive) {
  const blog = await archive.json("blog.json", {});

  if (!isObject(blog))
    throw new ArchiveError("This export's blog.json can't be read");

  const sourceBlogID = typeof blog.id === "string" ? blog.id : undefined;
  const settings = {};

  for (const name of Object.keys(require("../../models/blog").scheme.TYPE))
    if (blog[name] !== undefined) settings[name] = blog[name];

  const slugs = new Set();

  for (const entry of archive.names("templates/")) {
    const slug = entry.slice("templates/".length).split("/")[0];
    if (safeName(slug)) slugs.add(slug);
  }

  const templates = [];

  for (const slug of slugs) {
    const base = "templates/" + slug + "/";
    const metadata = await archive.json(base + "package.json", {});

    if (!isObject(metadata)) continue;

    const template = {
      id: typeof metadata.id === "string" ? metadata.id : "",
      slug,
      name:
        typeof metadata.name === "string" && metadata.name
          ? metadata.name
          : slug,
      description:
        typeof metadata.description === "string" ? metadata.description : "",
      localEditing: metadata.localEditing === true,
      package: { locals: isObject(metadata.locals) ? metadata.locals : {} },
      views: [],
      urlsFrom:
        typeof metadata.cloneFrom === "string" &&
        metadata.cloneFrom.startsWith("SITE:")
          ? metadata.cloneFrom
          : "",
    };

    // A local-editing template is in the folder too, which builds it
    if (!template.localEditing) {
      template.views = archive
        .names(base)
        .filter((entry) => !entry.endsWith("/"))
        .map((entry) => ({ name: entry.slice(base.length), entry }))
        .filter(({ name }) => name !== "package.json" && safeName(name));
    }

    templates.push(template);
  }

  return {
    format: 1,
    sourceBlogID,
    settings,
    redirects: [],
    notFound: { log: [], ignored: [] },
    entries: {},
    templates,
    assets: assetEntries(archive, "static/"),
    folder: folderEntries(archive, "folder/"),
    lost: ["dates", "redirects", "404s", "view URLs"],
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

  if (archive.has("blog.json")) return format1(archive);

  throw new ArchiveError(
    "This isn't a Blot export. It may have been cut short while downloading."
  );
}

module.exports = {
  read,
  isObject,
};
