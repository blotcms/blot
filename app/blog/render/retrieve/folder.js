// {{#folder}}: a folder of the blog and what is in it, a page at a time, in
// the order a file browser shows (plan issue #2693, step 9).
//
// A template picks its root folder with the folder_root local (default
// /Posts). A view whose URL patterns name a wildcard `path`, such as
// "/references{/*path}" and "/references/*path/page/:page", shows the folder
// at that path below the root. On any other view {{#folder}} shows the root,
// so a partial can list it on every page.
//
// On a folder route, a path which isn't a visible folder inside the root
// throws a 404 marked passOn: routes/view.js then moves on to the next route,
// so posts, folder files and the 404 page answer as before.
//
// Settings, from the view's locals or the template's:
//   folder_root             the root folder, default /Posts
//   folder_page_size        items per page, default 60, at most 500
//   folder_folders          first (default), last, mixed, hidden or only
//   folder_sort_order       asc (default) or desc
//   folder_hide_underscore  true hides names starting with _
//
// Not yet (see #2693): folder_depth (each directory's own items), the index
// post of a folder, an entry's own folder, folder_hide_empty, and exact
// totals when drafts or _ names are left out of a page.

const { compile, parse } = require("path-to-regexp");
const storage = require("../../../storage/folder");
const client = require("../../../models/client");
const Entry = require("../../../models/entry");
const { lexKey } = require("../../../models/entries/pathIndex");
const asRetriever = require("../../lib/asRetriever");
const paginationURLs = require("../../lib/paginationURLs");
const {
  pageNotFoundError,
  assertPageInRange,
} = require("../../lib/pageNotFound");
const BLOT_CDN_TOKEN = require("../replaceFolderLinks/cdnToken");
const {
  htmlExtRegex,
  fileExtRegex,
  encodeFolderPath,
  versionedFolderPath,
} = require("../replaceFolderLinks/shared");

const DEFAULT_ROOT = "/Posts";
const DEFAULT_PAGE_SIZE = 60;
const MAX_PAGE_SIZE = 500;
const FOLDERS = ["first", "last", "mixed", "hidden", "only"];
const IMAGE = /\.(jpe?g|png|gif|webp|avif|heic|heif|tiff?|bmp)$/i;

// How many of a folder's newest posts are checked for a cover
const COVER_CANDIDATES = 12;

function setting(req, res, name) {
  const fromView = res && res.locals ? res.locals[name] : undefined;
  if (fromView !== undefined) return fromView;
  const locals = (req.template && req.template.locals) || {};
  return locals[name];
}

// Thrown for a folder route whose path isn't a folder to show: a 404 which
// routes/view.js passes on to the next route instead of rendering
function passOn() {
  const error = pageNotFoundError();
  error.passOn = true;
  return error;
}

// As sync/update/drafts.js decides: a name starting with [draft] (case
// matters there), or a drafts folder
function isDraftName(name) {
  return name.startsWith("[draft]") || name.toLowerCase() === "drafts";
}

function hidden(name, hideUnderscore) {
  return (
    name[0] === "." ||
    name.toLowerCase().endsWith(".preview.html") ||
    isDraftName(name) ||
    (hideUnderscore && name[0] === "_")
  );
}

// The view's patterns, with the parameters each names. Those naming a
// wildcard `path` take a folder's path; a pattern which needs :page can't
// build a folder's own URL, so folderURL skips it when compile throws
function folderPatterns(req) {
  const patterns = Array.isArray(req.viewURLPatterns)
    ? req.viewURLPatterns.filter((p) => typeof p === "string")
    : [];

  return patterns
    .map((pattern) => {
      try {
        return { pattern, names: paramNames(parse(pattern).tokens) };
      } catch (e) {
        return null;
      }
    })
    .filter(Boolean);
}

function paramNames(tokens, names = new Set()) {
  for (const token of tokens) {
    if (token.type === "param" || token.type === "wildcard")
      names.add(token.name);
    else if (token.type === "group") paramNames(token.tokens, names);
  }
  return names;
}

function isFolderRoute(req) {
  return folderPatterns(req).some(({ names }) => names.has("path"));
}

// The URL of the folder at segments below the root, or null when the view
// has no pattern for it
function folderURL(patterns, segments) {
  for (const { pattern, names } of patterns) {
    if (segments.length && !names.has("path")) continue;
    if (!segments.length && names.size && !names.has("path")) continue;
    try {
      const url = compile(pattern)(segments.length ? { path: segments } : {});
      return url.startsWith("/") ? url : "/" + url;
    } catch (e) {
      // This pattern can't make it (e.g. a required path at the root)
    }
  }
  return null;
}

// The path segments the request names below the root, decoded, or null
// when one of them can never be a folder to show
function requestedSegments(req, hideUnderscore) {
  let raw = req.params && req.params.path;
  if (raw === undefined || raw === null || raw === "") return [];
  if (!Array.isArray(raw)) raw = String(raw).split("/");

  const segments = [];

  // routes/view.js decoded the URL before matching it, so the segments are
  // decoded already (but see resolveBelow): decoding again would break a
  // name holding %
  for (const segment of raw) {
    if (!segment) continue;
    if (segment === "." || segment === ".." || segment.includes("/"))
      return null;
    // No stored name holds a control character, and storage throws on a NUL
    // eslint-disable-next-line no-control-regex -- matching them is the point
    if (/[\u0000-\u001f\u007f]/.test(segment)) return null;
    if (hidden(segment, hideUnderscore)) return null;
    segments.push(segment);
  }

  return segments;
}

// routes/view.js decodes the URL, then models/template/getViewByURL's
// url.parse escapes a few characters again (a space becomes %20), so a
// segment may hold either spelling. The segments as they arrived are tried
// first, so a folder literally named "a%20b" still opens.
const AUTO_ESCAPED = /%(09|0A|0B|0C|0D|20|22|27|3C|3E|5C|5E|60|7B|7C|7D)/gi;

async function resolveBelow(blogID, root, segments) {
  const path = (list) =>
    list.reduce((dir, segment) => join(dir, segment), root);
  const unescaped = segments.map((segment) =>
    segment.replace(AUTO_ESCAPED, (match, hex) =>
      String.fromCharCode(parseInt(hex, 16))
    )
  );

  try {
    return await storage.resolveCaseInsensitive(blogID, path(segments));
  } catch (err) {
    const notFound =
      err && (err.code === "ENOENT" || err.name === "NotFoundError");
    if (!notFound || unescaped.every((s, i) => s === segments[i])) throw err;
    return storage.resolveCaseInsensitive(blogID, path(unescaped));
  }
}

function join(dir, name) {
  return dir === "/" ? "/" + name : dir + "/" + name;
}

// The href for a file: its versioned CDN URL, or the plain encoded path for
// what the CDN doesn't serve (as {{#folder_legacy}} does)
function fileURL(blogID, path, stat) {
  const cdnable =
    !path.split("/").some((segment) => segment[0] === ".") &&
    !htmlExtRegex.test(path) &&
    fileExtRegex.test(path);

  if (!cdnable) return encodeFolderPath(path);

  return (
    BLOT_CDN_TOKEN +
    versionedFolderPath(blogID, path, {
      size: stat.size,
      modified: stat.modified,
    })
  );
}

function published(entry) {
  return !!entry && !entry.draft && !entry.scheduled && !entry.deleted;
}

// The largest uncropped thumbnail, which keeps the original's aspect ratio
function largestThumbnail(thumbnail) {
  if (!thumbnail || typeof thumbnail !== "object") return null;
  return thumbnail.large || thumbnail.medium || thumbnail.small || null;
}

function coverOf(thumbnail) {
  if (!thumbnail || typeof thumbnail !== "object") return null;
  const size = thumbnail.medium || thumbnail.large || thumbnail.small;
  if (!size || !size.url) return null;
  return { url: size.url, width: size.width, height: size.height };
}

// The published posts below a folder, from the path index: their IDs, in
// path order
async function idsBelow(blogID, dir) {
  const prefix = dir === "/" ? "/" : dir + "/";
  // "0" is the character after "/", so this is every ID starting prefix
  const end = prefix.slice(0, -1) + "0";
  return client.zRangeByLex(lexKey(blogID), "[" + prefix, "(" + end);
}

async function countBelow(blogID, dir) {
  const prefix = dir === "/" ? "/" : dir + "/";
  const end = prefix.slice(0, -1) + "0";
  return client.zLexCount(lexKey(blogID), "[" + prefix, "(" + end);
}

// The thumbnail of the newest post below a folder that has one
async function coverBelow(blogID, dir) {
  const ids = await idsBelow(blogID, dir);
  if (!ids.length) return null;

  const scores = await client.zmScore("blog:" + blogID + ":entries", ids);
  const newest = ids
    .map((id, i) => ({ id, score: Number(scores[i]) || 0 }))
    .sort((a, b) => b.score - a.score)
    .slice(0, COVER_CANDIDATES)
    .map(({ id }) => id);

  const entries = await Entry.get(blogID, newest);

  for (const entry of entries || []) {
    if (!published(entry)) continue;
    const cover = coverOf(entry.thumbnail);
    if (cover) return cover;
  }

  return null;
}

async function folder(req, res) {
  const blogID = req.blog.id;
  const onRoute = isFolderRoute(req);
  const notFound = () => {
    if (onRoute) throw passOn();
    return null;
  };

  const hideUnderscore = setting(req, res, "folder_hide_underscore") === true;
  const order =
    setting(req, res, "folder_sort_order") === "desc" ? "desc" : "asc";
  const foldersSetting = setting(req, res, "folder_folders");
  const folders = FOLDERS.includes(foldersSetting) ? foldersSetting : "first";

  let pageSize = parseInt(setting(req, res, "folder_page_size"), 10);
  if (!Number.isInteger(pageSize) || pageSize < 1) pageSize = DEFAULT_PAGE_SIZE;
  pageSize = Math.min(pageSize, MAX_PAGE_SIZE);

  // The page number belongs to the folder only on its own route
  let pageNumber = 1;
  if (onRoute) {
    const raw = req.params.page ?? req.query.page;
    if (raw !== undefined && raw !== null && raw !== "") {
      if (!/^\d+$/.test(String(raw))) return notFound();
      pageNumber = parseInt(raw, 10);
      if (pageNumber < 1) return notFound();
    }
  }

  const segments = onRoute ? requestedSegments(req, hideUnderscore) : [];
  if (segments === null) return notFound();

  // The root and the folder, spelled as they are stored
  let rootSetting = setting(req, res, "folder_root");
  if (typeof rootSetting !== "string" || !rootSetting.trim())
    rootSetting = DEFAULT_ROOT;
  if (!rootSetting.startsWith("/")) rootSetting = "/" + rootSetting;
  rootSetting = rootSetting.replace(/\/+$/, "") || "/";

  let root;
  let dir;

  try {
    root =
      rootSetting === "/"
        ? "/"
        : await storage.resolveCaseInsensitive(blogID, rootSetting);
    dir = segments.length ? await resolveBelow(blogID, root, segments) : root;
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.name === "NotFoundError"))
      return notFound();
    throw err;
  }

  // The stored spelling of each segment below the root
  const stored =
    dir === root ? [] : dir.slice(root.length).split("/").filter(Boolean);
  if (stored.some((segment) => hidden(segment, hideUnderscore)))
    return notFound();

  let page;
  try {
    page = await storage.listPage(blogID, dir, {
      offset: (pageNumber - 1) * pageSize,
      limit: pageSize,
      order,
      folders,
    });
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.name === "NotFoundError"))
      return notFound();
    throw err;
  }

  const visible = page.entries.filter(
    (entry) => !hidden(entry.name, hideUnderscore)
  );

  const pagination = {
    total: Math.max(1, Math.ceil(page.total / pageSize)),
    current: pageNumber,
    page_size: pageSize,
    total_entries: page.total,
    next: pageNumber * pageSize < page.total ? pageNumber + 1 : null,
    previous: pageNumber > 1 ? pageNumber - 1 : null,
  };

  if (onRoute) assertPageInRange(res, pagination);

  const patterns = folderPatterns(req);

  // Each file's post, by path
  const filePaths = visible
    .filter((entry) => !entry.isDirectory)
    .map((entry) => join(dir, entry.name));
  const entries = filePaths.length ? await Entry.get(blogID, filePaths) : [];
  const entryByPath = new Map();
  for (const entry of entries || []) {
    if (entry && entry.path) entryByPath.set(entry.path, entry);
  }

  const items = await Promise.all(
    visible.map(async (entry, i) => {
      const path = join(dir, entry.name);
      const base = {
        name: entry.name,
        path,
        updated: entry.modified,
        first: i === 0,
        last: i === visible.length - 1,
        position: (pageNumber - 1) * pageSize + i + 1,
        index: null,
        items: null,
      };

      if (entry.isDirectory) {
        const [count, cover] = await Promise.all([
          countBelow(blogID, path),
          coverBelow(blogID, path),
        ]);

        return Object.assign(base, {
          url: folderURL(patterns, stored.concat(entry.name)),
          directory: true,
          file: false,
          size: null,
          entry: null,
          cover,
          entries: count,
          image: false,
          width: null,
          height: null,
          thumbnails: null,
        });
      }

      const post = entryByPath.get(path);
      const shown = published(post) ? post : null;
      const image = IMAGE.test(entry.name);
      const largest = image && shown ? largestThumbnail(shown.thumbnail) : null;

      return Object.assign(base, {
        url: fileURL(blogID, path, entry),
        directory: false,
        file: true,
        size: entry.size,
        entry: shown,
        cover: null,
        entries: null,
        image,
        width: largest ? largest.width : null,
        height: largest ? largest.height : null,
        thumbnails: image && shown ? shown.thumbnail || null : null,
      });
    })
  );

  const rootName = root === "/" ? "/" : root.split("/").pop();
  const breadcrumbs = [{ name: rootName, segments: [] }].concat(
    stored.map((name, i) => ({ name, segments: stored.slice(0, i + 1) }))
  );

  const result = {
    name: breadcrumbs[breadcrumbs.length - 1].name,
    path: dir,
    url: folderURL(patterns, stored),
    parent: stored.length ? folderURL(patterns, stored.slice(0, -1)) : null,
    breadcrumbs: breadcrumbs.map((crumb, i) => ({
      name: crumb.name,
      url: folderURL(patterns, crumb.segments),
      first: i === 0,
      last: i === breadcrumbs.length - 1,
    })),
    index: null,
    items,
    // Page links spell the folder as it is stored, like the item links,
    // not as the router lowercased it
    pagination: onRoute
      ? paginationURLs(
          Object.assign(Object.create(req), {
            // Encoded, since paginationURLs decodes params once itself
            params: Object.assign({}, req.params, {
              path: stored.map(encodeURIComponent),
            }),
          }),
          pagination
        )
      : pagination,
  };

  // On its own route the folder's list is the one the URL pages
  if (onRoute) res.locals.pagination = result.pagination;

  return result;
}

module.exports = asRetriever(folder);
