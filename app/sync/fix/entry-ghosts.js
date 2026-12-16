const Entries = require("../../models/entries");
const Entry = require("../../models/entry");
const storage = require("../../storage/folder");
const buildQueue = require("../buildQueue");
const pathNormalizer = require("../../helper/pathNormalizer");

// A folder post is synthesized at a "+"-stripped path with no file behind it
// (the aggregate for "/Album +" is stored at "/album"). resolvePath would
// never find a file there and drop it as a ghost on every sync/restart, so
// these entries are checked against their source "+" folder instead.
const folderPostFolder = require("../update/folderPostSourceFolder");

// The paths under which an entry's pending build may be in the build queue:
// its own, and its lowercased form, as Dropbox names a deleted file in lower
// case (clients/dropbox/delta.js)
function candidates(...paths) {
  return paths.flatMap((path) => [path, path.toLowerCase()]);
}

// Whether a path is on disk, for deciding that an entry has lost its file.
// Only a missing path is a no. Any other error (the disk failing, say) is
// thrown and stops the check, because a wrong "gone" drops a live entry.
// A symlink at the path counts as there: it used to be followed, and the
// entry of a file which has become a link is not ours to drop.
async function present(blogID, path) {
  try {
    await storage.stat(blogID, path);
    return true;
  } catch (err) {
    if (err.code === "ELOOP") return true;
    if (err.code === "ENOENT") return false;
    throw err;
  }
}

// As present, but the path must not be a directory
async function presentFile(blogID, path) {
  try {
    return !(await storage.stat(blogID, path)).isDirectory;
  } catch (err) {
    if (err.code === "ELOOP") return true;
    if (err.code === "ENOENT") return false;
    throw err;
  }
}

// As present, but the path must be a directory
async function presentDirectory(blogID, path) {
  try {
    return (await storage.stat(blogID, path)).isDirectory;
  } catch (err) {
    if (err.code === "ELOOP") return true;
    if (err.code === "ENOENT") return false;
    throw err;
  }
}

// Resolves to the first candidate which is on disk, or to nothing if none
// is. An error checking a candidate is thrown.
async function resolvePath(blogID, path) {
  const candidates = [];

  candidates.push(path);
  // try removing leading whitespace
  candidates.push(path.trim());

  // 1 /Foo/Bar/Baz/Bat.jpg
  // - /Foo/Bar/Baz/bat.jpg
  // - /Foo/Bar/baz/bat.jpg
  // - /Foo/bar/baz/bat.jpg
  // - /foo/bar/baz/bat.jpg

  if (path.toLowerCase() !== path) {
    const dirs = path.split("/");

    for (let i = dirs.length - 1; i >= 0; i--) {
      dirs[i] = dirs[i].toLowerCase();
      candidates.push(dirs.join("/"));
      candidates.push(dirs.join("/").trim());
    }
  }

  // The entry's own path counts whatever is there, as it always has. A
  // respelling of it must be a file: an entry moved onto a directory of the
  // same name would never be dropped
  if (await present(blogID, path)) return path;

  for (const filePath of candidates.slice(1)) {
    if (await presentFile(blogID, filePath)) return filePath;
  }

  // The candidates above only ever lowercase, so an entry stored as
  // /posts/a.md misses its file at /Posts/a.md, and was dropped as a ghost
  // (15 Nov 2026: every older post of a blog). Look the path up ignoring
  // case before deciding it's gone.
  for (const filePath of new Set([path, path.trim()])) {
    const found = await resolveIgnoringCase(blogID, filePath);
    if (found) return found;
  }
}

// The stored spelling of the file that path names ignoring case, or nothing
// if there is none (a directory doesn't count: an entry is a file). Any
// error other than not found is thrown, as in present.
async function resolveIgnoringCase(blogID, path) {
  try {
    const found = await storage.resolveCaseInsensitive(blogID, path);
    const stat = await storage.stat(blogID, found);
    return stat.isDirectory ? undefined : found;
  } catch (err) {
    if (err.code === "ENOENT") return;
    throw err;
  }
}

// A run that would drop more than this share of a blog's entries, and at
// least MASS_DROP_MIN of them, drops none and fails instead. Ghosts are
// leftovers, a few at a time; a run that finds a large share of the blog
// missing more likely has the wrong idea of where its files are (a case or
// normalisation mismatch, a folder that isn't there yet), and dropping them
// would unpublish the posts. The path fixes are still made and the other
// checks still run (continueFix); the error shows in the sync digest, once
// while it lasts. Nothing else drops a ghost, so when they are real, someone
// runs Fix(blog, { allowMassDrop: true }) for the blog.
const MASS_DROP_SHARE = 0.25;
const MASS_DROP_MIN = 10;

function massDrop(missing, live) {
  return missing >= MASS_DROP_MIN && missing > live * MASS_DROP_SHARE;
}
// The purpose of this script was to resolve an issue with entries having
// path properties that were not equal to the location of the file on disk
// if the file system is case sensitive.
// Entries.each reads one full entry (content included) at a time, but for
// a blog with very large posts the string of already-processed entries can
// pile up in memory faster than V8 gets a chance to reclaim it. Yielding to
// the event loop every YIELD_EVERY entries gives it that chance, bounding
// peak memory instead of letting it climb for the length of the walk.
const YIELD_EVERY = 50;

async function main(blog, options = {}) {
  let missing = [];
  let edit = [];
  const report = [];
  let count = 0;
  let live = 0;

  async function done() {
    count++;
    if (count % YIELD_EVERY === 0)
      await new Promise(function (resolve) {
        setImmediate(resolve);
      });
  }

  async function inspect(_entry) {
    if (!_entry) return done();

    if (_entry.deleted) return done();

    live++;

    // Folder posts have no file at their own path; they are ghosts only if
    // the "+" folder they were built from is gone - or has been replaced by
    // a plain file, which can no longer aggregate anything.
    // Only the id and path are kept for remediation below - holding on to
    // the full entry (content included) for every ghost found would grow
    // with the aggregate content size of the corrupted blog this check is
    // meant to repair.
    const multiFolder = folderPostFolder(_entry);
    if (multiFolder) {
      if (!(await presentDirectory(blog.id, multiFolder))) {
        missing.push({
          id: _entry.id,
          path: _entry.path,
          queued: candidates(_entry.path, multiFolder),
        });
      }
      return done();
    }

    const path = await resolvePath(blog.id, _entry.path);

    if (path && path !== _entry.path) {
      edit.push({ id: _entry.id, oldPath: _entry.path, path: path });
    } else if (!path) {
      missing.push({
        id: _entry.id,
        path: _entry.path,
        queued: candidates(_entry.path),
      });
    }
    return done();
  }

  await Entries.each(blog.id, async function (_entry) {
    await inspect(_entry);
  });

  // A file deleted from the folder whose path is still in the build queue
  // has an entry the build will drop: it is pending, not a ghost
  if (missing.length) {
    const queued = await buildQueue.has(
      blog.id,
      missing.flatMap((item) => item.queued)
    );
    missing = missing
      .filter(
        (item) => !item.queued.some((path) => queued.has(pathNormalizer(path)))
      )
      .map(({ id, path }) => ({ id, path }));
  }

  // An entry already stored at the path its file was found under is the
  // live one: this entry is a stale duplicate (a case-only rename whose
  // delete was missed), to drop rather than rewrite into a second copy. The
  // same goes for a second stale entry whose file another already claimed.
  // An entry whose id is still its old spelling finds itself there: that is
  // no duplicate
  const claimed = new Set();
  const edits = edit;
  edit = [];
  for (const item of edits) {
    const target = pathNormalizer(item.path);
    const stored = await Entry.get(blog.id, item.path);
    const self =
      stored && pathNormalizer(stored.id || "") === pathNormalizer(item.id);
    if (claimed.has(target) || (stored && !stored.deleted && !self)) {
      missing.push({ id: item.id, path: item.oldPath });
    } else {
      claimed.add(target);
      edit.push(item);
    }
  }

  if (!missing.length && !edit.length) return;

  if (massDrop(missing.length, live) && !options.allowMassDrop) {
    for (const item of edit) {
      await Entry.set(blog.id, item.id || item.oldPath, { path: item.path });
    }

    const err = new Error(
      `entry-ghosts: refusing to drop ${missing.length} of ${live} entries in one run`
    );
    err.code = "EMASSDROP";
    err.continueFix = true;
    err.missing = missing.slice(0, 20).map((item) => item.path);
    err.report = edit.map((item) => [
      "CASE",
      { oldPath: item.oldPath, path: item.path },
    ]);
    throw err;
  }

  // One row per repair, like the other checks, so the report's length
  // is the number of repairs.
  missing.forEach(function (item) {
    report.push(["MISSING", item]);
  });

  edit.forEach(function (item) {
    report.push(["CASE", { oldPath: item.oldPath, path: item.path }]);
  });

  for (const item of edit) {
    await Entry.set(blog.id, item.id || item.oldPath, { path: item.path });
  }

  for (const item of missing) {
    const dropID = item.id && item.id !== item.path ? item.id : item.path;
    await Entry.drop(blog.id, dropID);
  }

  return report;
}

module.exports = main;
