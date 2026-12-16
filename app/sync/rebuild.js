const ensure = require("../helper/ensure");
const Update = require("./update");
const dependents = require("./update/dependents");
const storage = require("../storage/folder");
const messenger = require("./messenger");
const statusPath = require("../clients/util/statusPath");
const assets = require("../storage/assets");
const Transformer = require("../helper/transformer");
const Blog = require("../models/blog");
const build = require("../build");
const { isRedisUnavailableError } = require("../helper/redisUnavailable");

// Lists every file under the blog's folder as a blog-relative path. Directories
// are read one at a time, and only their names are read: a directory's listing
// says which entries are directories, so there is nothing to stat. Symlinks are
// not listed (storage/folder skips them). The order of the results is not
// guaranteed. An error reading the folder itself is thrown; an error reading a
// subdirectory is skipped, so one unreadable folder does not lose the rest.
async function walk(blogID) {
  const results = [];
  const pending = ["/"];
  let isRoot = true;

  while (pending.length) {
    const current = pending.pop();
    const reading = isRoot;
    let entries;

    isRoot = false;

    try {
      entries = await storage.listNames(blogID, current);
    } catch (err) {
      if (reading) throw err;
      continue;
    }

    for (const { name, isDirectory } of entries) {
      const file = (current === "/" ? "" : current) + "/" + name;

      if (isDirectory) {
        // A "+" folder is a rebuild target in its own right. Once it has
        // been emptied no file path surfaces it, but its stale aggregate
        // entry still needs the EMPTY cleanup, so record the directory too.
        if (name.endsWith("+")) results.push(file);
        pending.push(file);
      } else {
        results.push(file);
      }
    }
  }

  return results;
}

module.exports = async function main(blogID, options = {}) {
  ensure(blogID, "string").and(options, "object");

  const blog = await Blog.get({ id: blogID });

  if (!blog) throw new Error("No blog");

  const fallbackMessenger =
    options.log && options.status ? null : messenger(blog);
  const log = options.log || fallbackMessenger.log;
  const status = options.status || fallbackMessenger.status;
  // Update's ordinary "Syncing" statuses would split the progress stream.
  // Rebuild publishes the more specific, counted status below instead.
  const updateStatus = function () {};
  const update = new Update(blog, log, updateStatus);

  // Before anything is wiped or built: a deploy can kill a rebuild after it
  // has written entries and before its last bump, and the sweep skips a blog
  // whose cacheID hasn't moved (storage/sweep)
  await Blog.set(blogID, { cacheID: Date.now() });

  // options.paths rebuilds just those (the sweep's, for entries linking
  // generated files that have gone: storage/sweep/generated.js). One no
  // longer in the folder is left out: building it would remove its entry,
  // which is Fix()'s call, not this one's.
  const paths = options.paths
    ? await existing(blog.id, options.paths)
    : await walk(blog.id);

  if (options.thumbnails) {
    await wipeCache({
      blogID: blog.id,
      label: "thumbnails",
      directory: "_thumbnails",
    });
  }

  if (options.imageCache) {
    await wipeCache({
      blogID: blog.id,
      label: "image-cache",
      directory: "_image_cache",
    });
  }

  // Files inside a + folder all rebuild the same aggregated entry.
  // Process each multi-folder once so a 50-file album is not built
  // 50 separate times during a full rebuild.
  const updatePaths = [];
  const updatePathCounts = new Map();

  paths.forEach(function (path) {
    const multiInfo = build.findMultiFolder(path);

    if (multiInfo) {
      if (!updatePathCounts.has(multiInfo.folderPath)) {
        updatePaths.push(multiInfo.folderPath);
        updatePathCounts.set(multiInfo.folderPath, 0);
      }
      updatePathCounts.set(
        multiInfo.folderPath,
        updatePathCounts.get(multiInfo.folderPath) + 1
      );
      return;
    }

    updatePaths.push(path);
    updatePathCounts.set(path, 1);
  });

  const total = paths.length;
  let current = 0;
  let failed = 0;
  let firstError = null;

  // One at a time on purpose: Entry.set is not safe for two paths of a
  // blog at once (URL claims in models/entry/_setUrl.js and the blog
  // menu in models/entry/_assign.js are read-then-write), see #2258.
  for (const path of updatePaths) {
    current += updatePathCounts.get(path);
    status(`(${current}/${total}) Building ${statusPath(path)}`);

    let err = null;
    let result;

    try {
      result = await update(path);
    } catch (e) {
      err = e;
    }

    // Redis is unavailable, so every path after this one would fail
    // the same way. Stop, and tell the caller.
    if (err && isRedisUnavailableError(err)) {
      log("Rebuild stopped, Redis is unavailable", err.message);
      throw err;
    }

    // Any other error is about this one file (update reports some as
    // err, such as a symlink in the way, and others in result.error)
    // and must not stop the rebuild of the others. Count them and
    // say so once at the end.
    const fileError = err || (result && result.error);

    if (fileError) {
      failed++;
      if (!firstError) firstError = fileError;
    }
  }

  // What depends on the rebuilt files, once each (update/dependents.js), as
  // a sync does when it ends: a rebuild may run without the folder lock, and
  // then no sync's end comes after it. An entry this rebuild saved after the
  // files it depends on is skipped, so most are not built twice.
  try {
    const rebuilt = await dependents.drain(blogID, {
      track: update.track,
      status,
      log,
    });
    if (rebuilt) log("Rebuilt " + rebuilt + " dependent entries");
  } catch (err) {
    if (isRedisUnavailableError(err)) throw err;
    log("Error rebuilding dependent entries", err.message);
  }

  if (failed) {
    log(
      `Rebuild finished but ${failed} of ${updatePaths.length} paths failed to build, e.g. ${firstError.message || firstError}`
    );
  }

  // Rebuild can change every entry's parsed fields (e.g. dateStamp,
  // after a dateFormat/timeZone change) without going through
  // sync/index.js's normal "done" flow, which is what usually bumps
  // cacheID. The render caches in the models (e.g. Entries.getCachedPage) key on
  // blogID + cacheID, so without this an unchanged cacheID means a
  // rebuild's fresh entries never invalidate that cache - see
  // https://github.com/blotcms/blot/issues/1844
  await Blog.set(blogID, { cacheID: Date.now() });
};

async function existing(blogID, paths) {
  const found = [];

  for (const path of new Set(paths))
    if (await storage.exists(blogID, path)) found.push(path);

  return found;
}

async function wipeCache({ blogID, label, directory }) {
  const store = new Transformer(blogID, label);

  await store.flush();
  // The writers recreate the directory when they next need it
  await assets.remove(blogID, directory);
}
