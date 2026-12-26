// Helpers shared by the build-time folderAssets plugin and the template
// link wrapper (models/template/util/resolveFolderLinks), so the two can't
// drift apart.
const contentVersion = require("../../../helper/contentVersion");
const htmlExtRegex = /\.html$/;
const fileExtRegex = /[^/]*\.[^/]*$/;

const parseSrcset = (value) => {
  if (typeof value !== "string") {
    return null;
  }

  const candidates = value.split(",");
  const parsed = [];

  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (!trimmed) {
      return null;
    }

    const parts = trimmed.split(/\s+/);
    const url = parts.shift();
    if (!url) {
      return null;
    }

    parsed.push({
      url,
      descriptor: parts.length ? parts.join(" ") : "",
    });
  }

  return parsed;
};

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Matches an absolute URL on one of the blog's own hosts
// (https://blog.example.com/photo.jpg, //blog.example.com/photo.jpg), up to
// the end of the host.
const hostPatterns = (hosts) =>
  (hosts || []).map(
    (host) => new RegExp(`^(?:https?:)?//${escapeRegex(host)}(?=[/?#]|$)`, "i")
  );

// Strips the blog's own host from an absolute URL, leaving a path that is
// then treated like any other folder-relative link. Returns the value
// unchanged if it isn't on one of the blog's hosts.
const stripOwnHost = (patterns, value) => {
  for (const pattern of patterns) {
    if (pattern.test(value)) return value.replace(pattern, "") || "/";
  }
  return value;
};

// The path of a link without its ?query or #hash.
const pathPartOf = (value) => {
  const cutIndex = value.search(/[#?]/);
  return cutIndex === -1 ? value : value.slice(0, cutIndex);
};

// Folder URLs (%%BLOT_CDN%%/<blogID>/folder/v-<version><path>) are built
// from the decoded, case-corrected path on disk, so percent-encode each
// segment: a literal space would split a srcset candidate in two, a literal
// '%', '#' or '?' would be misread by the browser or the CDN route, and
// encodeURIComponent's leftovers (! ' ( ) *) can end an unquoted CSS url()
// or a quoted attribute.
const encodeFolderPath = (path) =>
  path
    .split("/")
    .map((segment) =>
      encodeURIComponent(segment).replace(
        /[!'()*]/g,
        (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase()
      )
    )
    .join("/");

// The path of a folder file on the CDN, /<blogID>/folder/v-<version><path>:
// the file's key in the storage bucket ({blogID}/folder/{path}) with the
// version inserted, so Bunny can fetch it from the bucket by dropping that
// segment (see "Folder files from the bucket" in
// config/storage-bucket/README.md). path is the decoded path in the folder,
// put in NFC as storage/folder keys objects (helper/pathNormalizer): a link
// written in NFD finds the file through a stat, but S3 matches keys byte for
// byte.
const folderCdnPath = (blogID, version, path) =>
  `/${blogID}/folder/v-${version}${encodeFolderPath(path.normalize("NFC"))}`;

// The same, for a path relative to the blog folder, given its storage/folder
// stat. Used by the routes which redirect large files to the CDN.
const versionedFolderPath = (blogID, path, stat) =>
  folderCdnPath(blogID, contentVersion.fromFolderStat(stat), path);

// Decodes the path portion of a folder link. Split off any ?query and
// #hash first, so an encoded '#' or '?' in a file name isn't mistaken for
// one. A path that isn't valid percent-encoding (e.g. '/100% luck.jpg' in a
// link baked before paths were encoded) is returned unchanged.
const decodeFolderPath = (path) => {
  try {
    return decodeURIComponent(path);
  } catch (err) {
    return path;
  }
};

// A {{#cdn}} target the template parser and the manifest builder will accept
// (no whitespace, backslash, NUL, braces, ".." segment or "//", and short
// enough). Shared by models/template/util/resolveFolderLinks (which only
// wraps safe links) and retrieve/cdn.js (which leaves unsafe targets exactly
// as written).
const isSafeCdnTarget = (target) =>
  typeof target === "string" &&
  target.length <= 255 &&
  !/[\s\\\0{}]|\.\.|\/\//.test(target);

// Links a browser only honours, or only reads correctly, on the page's own
// domain, so they stay there rather than pointing at the CDN:
//   - <use href="/icons.svg#menu"> and <track src>, which are blocked
//   - <a download="Name.pdf">, whose name is ignored
//   - <link rel="manifest">, whose own links are relative to where it is served
// getAttribute(name) returns undefined for an attribute the element lacks.
function needsOwnDomain(tagName, getAttribute) {
  switch (tagName) {
    case "use":
    case "track":
      return true;
    case "a":
    case "area":
      return getAttribute("download") !== undefined;
    case "link":
      return /(^|\s)manifest(\s|$)/i.test(getAttribute("rel") || "");
    default:
      return false;
  }
}

module.exports = {
  needsOwnDomain,
  isSafeCdnTarget,
  htmlExtRegex,
  fileExtRegex,
  parseSrcset,
  hostPatterns,
  stripOwnHost,
  pathPartOf,
  encodeFolderPath,
  decodeFolderPath,
  folderCdnPath,
  versionedFolderPath,
};
