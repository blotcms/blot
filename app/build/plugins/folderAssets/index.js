const fs = require("fs-extra");
const cheerio = require("cheerio");
const { join, resolve, posix } = require("path");
const BLOT_CDN_TOKEN = require("../../../blog/render/replaceFolderLinks/cdnToken");
const unwrapFolderLink = require("../../../blog/render/replaceFolderLinks/unwrapFolderLink");
const {
  GLOBAL_STATIC_DIR,
  BLOG_STATIC_PATHS,
  isReservedStaticPath,
} = require("../../../blog/lib/staticPaths");
const blogHosts = require("../../../blog/lib/blogHosts");
const { staticSuffix } = require("../../../blog/lib/staticVersion");
const { report } = require("../../flags");
const {
  hashFolderFile,
  folderUrl,
  PENDING_VERSION,
} = require("../../../blog/render/replaceFolderLinks/folderFile");
const {
  htmlExtRegex,
  fileExtRegex,
  parseSrcset,
  needsOwnDomain,
  hostPatterns: toHostPatterns,
  stripOwnHost: stripHost,
  pathPartOf,
  encodeFolderPath,
  decodeFolderPath,
} = require("../../../blog/render/replaceFolderLinks/shared");

const ATTRS = ["href", "src", "poster"];

// A missing file with one of these extensions, linked from src, poster or
// srcset, is baked as a pending CDN URL (see bakeValue). Only images: an
// href can name a page or route the blog serves itself (/feed.rss), and the
// CDN only serves files.
const PENDING_EXT_REGEX = /\.(avif|gif|jpe?g|png|svg|webp)$/i;

// Bounds concurrent file reads/hashes for one entry (a gallery post can
// reference dozens of files).
const HASH_CONCURRENCY = 8;

// An entry belongs to exactly one blog forever, so - unlike template CSS/JS,
// which can be rendered by many different blogs - a relative link inside an
// entry's content can be resolved to a versioned CDN URL once, at build
// time, instead of on every request. This plugin runs at the end of the
// render-stage plugin list (app/build/plugins/index.js), after everything
// that could itself introduce a new folder-relative link (e.g. autoImage),
// and rewrites href/src/poster/srcset attributes that
// app/build/dependencies/index.js has already resolved to absolute paths
// inside the blog's own folder. The result is baked with the %%BLOT_CDN%%
// token (see cdnToken.js) rather than the real CDN origin, which
// middleware.js resolves unconditionally on every response.
//
// The baked version is frozen into entry.html, so every file baked here is
// returned as a new dependency: entry.dependencies is diffed into a Redis
// reverse index by app/models/entry/_rebuildDependencyGraph.js, and
// app/sync/update/rebuildDependents.js rebuilds (and so re-bakes) any entry
// that depends on a file whenever it changes, is renamed, or is deleted.
// app/build/dependencies/index.js only records href/src, so poster and
// srcset (and links spliced in from another entry's already-baked HTML by
// the wikilinks plugin) would otherwise never invalidate.
//
// Front matter can replace derived markup fields outright (body, teaser,
// teaserBody - see build/prepare). That happens after the plugins have run,
// so build/index.js bakes those fields separately with bakeHTML below and
// merges the dependencies it returns.
//
// Note that baked links can exist before this plugin runs: wikilinks is
// first, and splices other entries' stored (already baked) HTML into the
// post, so every plugin in between can see %%BLOT_CDN%% URLs.
//
// Links that are already baked for this blog are unwrapped and re-baked
// rather than skipped, so a copy of another entry's HTML (wikilink embeds)
// gets a fresh version instead of the embedded entry's stale one.
async function render($, options) {
  const { dependencies } = await bake($, options);

  return { newDependencies: dependencies };
}

// Bakes an HTML string, for markup which doesn't go through the plugin
// pipeline (front matter overrides). options are the same as render's:
// { blogID, handle, domain, path }. Returns { html, dependencies }; html is
// the input, untouched, if there was nothing to bake.
async function bakeHTML(html, options) {
  const $ = cheerio.load(html, { decodeEntities: false }, false);
  const { dependencies, changed } = await bake($, options);

  return { html: changed ? $.html() : html, dependencies };
}

function makeContext(options) {
  const blogID = options.blogID;
  // Absolute URLs on one of the blog's own hosts (https://blog.example.com/
  // photo.jpg) are baked like relative links; see stripOwnHost.
  const hostPatterns = toHostPatterns(
    blogHosts({
      handle: options.handle,
      domain: options.domain,
    })
  );
  // Resolved path -> Promise<{ path, version }>, so a file referenced
  // several times in one entry (src and srcset) is only read and hashed once.
  return {
    blogID,
    dependencies: new Set(),
    hostPatterns,
    entryPath: options.path,
    files: new Map(),
    globalFiles: new Map(),
    changed: false,
  };
}

async function bake($, options) {
  const ctx = makeContext(options);
  const dependencies = ctx.dependencies;
  const tasks = [];

  $("[href], [src], [poster], [srcset]").each(function () {
    const $el = $(this);

    if (needsOwnDomain(this.name, (name) => $el.attr(name))) return;

    ATTRS.forEach((attr) => {
      const value = $el.attr(attr);

      if (!value || typeof value !== "string") return;

      tasks.push(() =>
        bakeValue(ctx, value, attr).then((result) => {
          if (result === null) return;
          $el.attr(attr, result);
          ctx.changed = true;
        })
      );
    });

    const srcset = $el.attr("srcset");

    if (srcset) {
      tasks.push(() =>
        rewriteSrcset(ctx, srcset).then((rebuilt) => {
          if (rebuilt === null) return;
          $el.attr("srcset", rebuilt);
          ctx.changed = true;
        })
      );
    }
  });

  await eachLimit(tasks, HASH_CONCURRENCY);

  return {
    dependencies: Array.from(dependencies),
    changed: ctx.changed,
  };
}

// Runs tasks (functions returning promises) with at most `limit` in flight.
// The first failure rejects, and no task starts after it, as async.eachLimit
// did; tasks already running finish on their own.
async function eachLimit(tasks, limit) {
  let next = 0;
  let failed = false;

  async function worker() {
    while (!failed && next < tasks.length) {
      const task = tasks[next++];

      try {
        await task();
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  }

  const workers = [];

  for (let i = 0; i < Math.min(limit, tasks.length); i++) {
    workers.push(worker());
  }

  await Promise.all(workers);
}

// Same-host absolute URLs are baked at build time too, so nothing about them
// is left to do later. The host is stripped, leaving a path that is then
// treated like any other folder-relative link. Returns the value unchanged
// if it isn't on one of the blog's hosts.
function stripOwnHost(ctx, value) {
  return stripHost(ctx.hostPatterns, value);
}

function resolveAgainstEntry(ctx, value) {
  if (!ctx.entryPath || !value) return value;
  // absolute paths, URLs (any scheme or //host), fragments and queries
  if (/^([a-z][a-z0-9+.-]*:|\/|#|\?)/i.test(value)) return value;
  if (value.indexOf(BLOT_CDN_TOKEN) > -1) return value;

  const cutIndex = value.search(/[#?]/);
  const pathPart = cutIndex === -1 ? value : value.slice(0, cutIndex);
  const suffix = cutIndex === -1 ? "" : value.slice(cutIndex);

  if (!pathPart) return value;

  return posix.resolve(posix.dirname(ctx.entryPath), pathPart) + suffix;
}

function isEligible(value) {
  if (!value || typeof value !== "string") return false;
  if (value.indexOf("://") > -1) return false;
  if (value.startsWith("data:")) return false;
  if (value.indexOf(BLOT_CDN_TOKEN) > -1) return false;
  if (value.charAt(0) !== "/") return false;

  const pathPart = pathPartOf(value);

  // Reserved global-static prefixes (/fonts, /icons...) stay eligible: they
  // are baked from the global static directory when the file is there, see
  // globalStaticFileExists.

  if (htmlExtRegex.test(pathPart)) return false;
  if (!fileExtRegex.test(pathPart)) return false;

  return true;
}

// Returns the new attribute value, or null to leave it untouched. attr is
// the attribute the value came from: href, src, poster or srcset.
//
// poster and srcset aren't normalized by app/build/dependencies/index.js
// (it only walks href/src), so a value of theirs that is relative to the
// entry (poster="movie.jpg") is first resolved against the entry's own path.
async function bakeValue(ctx, value, attr) {
  if (attr === "poster" || attr === "srcset") {
    value = resolveAgainstEntry(ctx, value);
  }

  const unwrapped = unwrapFolderLink(value, ctx.blogID);
  const wasBaked = unwrapped !== null;
  const raw = wasBaked ? unwrapped : stripOwnHost(ctx, value);

  if (!isEligible(raw)) return null;

  const result = await resolveBuildFile(ctx, raw);

  if (result) {
    if (result.path) addDependency(ctx, result.path);
    return result.url;
  }

  // No file behind the link (or the file behind an already-baked link is
  // gone). Still record the dependency so the entry is rebuilt, and baked,
  // if the file (re)appears - regardless of whether another entry's HTML
  // we embedded had already dropped back to the plain path.
  //
  // The path is decoded the way resolveBuildFile decodes it (baked links
  // hold an encoded path too), because the file which arrives is
  // "/my pic.jpg" and not "/my%20pic.jpg".
  const path = decodeFolderPath(pathPartOf(raw));

  addDependency(ctx, path);

  // Its arrival rebuilds the entry, which clears the flag
  if (attr === "href" ? isLinkedFile(path) : isPendingImage(path)) {
    report({
      code: attr === "href" ? "BROKEN_FILE_LINK" : "BROKEN_IMAGE",
      targets: [path],
    });
  }

  // A post often syncs before its images. Left on the blog's own domain,
  // each missing image is a request to the origin from the visitor's IP,
  // and an image-heavy page (or a feed reader's early copy) is a burst of
  // them that the rate limit and fail2ban count against the visitor. So
  // link it on the CDN, with the path as written (the case the author
  // used), which the CDN route serves case-insensitively once the file
  // syncs. Its arrival rebuilds the entry (it depends on the path), which
  // bakes the content-versioned URL in place of this one.
  if (attr !== "href" && isPendingImage(path)) {
    const suffix = raw.slice(pathPartOf(raw).length);
    return folderUrl(ctx.blogID, path, PENDING_VERSION, suffix);
  }

  // Otherwise drop a baked link back to the plain path (which the origin
  // serves) instead of keeping a URL for a now-missing versioned file.
  return wasBaked ? raw : null;
}

// Whether a link to a missing path is a link to a file in the blog's folder
// which isn't there, rather than to a page or a route the blog serves
// (/feed.rss, /style.css from the template). Only kinds of file a template
// never serves count, in the places isPendingImage allows.
const LINKED_FILE_EXT_REGEX =
  /\.(avif|gif|jpe?g|png|svg|webp|heic|tiff?|pdf|docx?|xlsx?|pptx?|odt|rtf|epub|zip|mp3|m4a|wav|flac|ogg|mp4|m4v|mov|webm)$/i;

function isLinkedFile(path) {
  return LINKED_FILE_EXT_REGEX.test(path) && isFolderPath(path);
}

// Whether a missing file is baked as a pending CDN URL. Only a path in the
// blog's folder: not a network-path reference to another host
// (//example.org/a.jpg), a global static path (/katex/...) or a generated
// asset (/_assets/..., in storage/assets, which the CDN's folder route
// never reads). The CDN route never serves a dot segment either (a dotfile,
// or a '..' the browser would have resolved against the page instead), so
// those stay on the blog's domain.
function isPendingImage(path) {
  return PENDING_EXT_REGEX.test(path) && isFolderPath(path);
}

function isFolderPath(path) {
  return (
    !path.startsWith("//") &&
    !isReservedStaticPath(path) &&
    !BLOG_STATIC_PATHS.some((dir) =>
      path.toLowerCase().startsWith(dir + "/")
    ) &&
    !path.split("/").some((segment) => segment.charAt(0) === ".")
  );
}

// An entry is always rebuilt when its own file changes, and (like
// app/build/dependencies/index.js) shouldn't be recorded as a dependent of
// itself - e.g. an image-as-entry pointing at its own file. The URL is still
// baked; only the graph edge is skipped.
function addDependency(ctx, path) {
  if (ctx.entryPath && path.toLowerCase() === ctx.entryPath.toLowerCase()) {
    return;
  }

  ctx.dependencies.add(path);
}

async function rewriteSrcset(ctx, value) {
  const candidates = parseSrcset(value);
  if (!candidates) return null;

  let changed = false;

  // Sequential, so one srcset holds at most one file open and the outer
  // HASH_CONCURRENCY bound on attribute tasks is a real bound.
  const rebuilt = [];

  for (const candidate of candidates) {
    const result = await bakeValue(ctx, candidate.url, "srcset");
    const url = result === null ? candidate.url : result;

    if (result !== null) changed = true;

    rebuilt.push(candidate.descriptor ? `${url} ${candidate.descriptor}` : url);
  }

  return changed ? rebuilt.join(", ") : null;
}

// Resolves a folder-relative attribute value (already an absolute path
// inside the blog's folder, per app/build/dependencies/index.js) into a
// %%BLOT_CDN%%-prefixed, versioned URL. Returns { url, path } (path being
// the case-corrected file path, for recording as a dependency), or null
// (ENOENT) if there's no matching file, in which case the link is left
// untouched.
async function resolveBuildFile(ctx, value) {
  const { blogID } = ctx;
  const hashIndex = value.indexOf("#");
  const hash_ = hashIndex > -1 ? value.slice(hashIndex) : "";
  value = hashIndex > -1 ? value.slice(0, hashIndex) : value;

  // Split off the query before decoding, so an encoded '?' (or '#', above)
  // in a file name stays part of the path. e.g. '100% luck.jpg' isn't valid
  // percent-encoding, and is left unchanged.
  const [encodedPath, ...rest] = value.split("?");
  const query = rest.length ? `?${rest.join("?")}` : "";
  const pathFromValue = decodeFolderPath(encodedPath);

  // Checked after percent-decoding (e.g. /f%6Fnts). A file
  // in the global static directory wins, otherwise the path is looked up in
  // the blog's folder like any other.
  if (
    isReservedStaticPath(pathFromValue) &&
    (await globalStaticFileExists(ctx, pathFromValue))
  ) {
    return {
      url:
        BLOT_CDN_TOKEN +
        encodeFolderPath(pathFromValue) +
        staticSuffix(pathFromValue, query + hash_),
      // Not a file in the blog's folder, so there is nothing to depend on.
      path: null,
    };
  }

  const cacheKey = resolve("/", pathFromValue);

  if (!ctx.files.has(cacheKey)) {
    ctx.files.set(cacheKey, hashFolderFile(blogID, cacheKey));
  }

  const file = await ctx.files.get(cacheKey);

  if (!file) return null;

  const { path: resolvedPath, version } = file;

  return {
    url: folderUrl(blogID, resolvedPath, version, query + hash_),
    path: resolvedPath,
  };
}

// Whether a reserved path (/fonts/...) is a file in Blot's global static
// directory. A path which only looks reserved until it is normalized
// (/fonts/../x) never counts, so it can't reach outside the directory.
function globalStaticFileExists(ctx, path) {
  const normalized = posix.normalize(path);

  if (!isReservedStaticPath(normalized)) return Promise.resolve(false);

  if (!ctx.globalFiles.has(normalized)) {
    ctx.globalFiles.set(
      normalized,
      fs.stat(join(GLOBAL_STATIC_DIR, normalized)).then(
        (stat) => stat.isFile(),
        () => false
      )
    );
  }

  return ctx.globalFiles.get(normalized);
}

module.exports = {
  render,
  bakeHTML,
  // Internal build optimization, not a user setting: always runs, and is
  // hidden from the plugins page (see dashboard/site/load/plugins.js).
  optional: false,
  category: "assets",
  title: "Folder assets",
  description:
    "Bake relative links to files in the blog's folder into versioned CDN URLs at build time",
};
