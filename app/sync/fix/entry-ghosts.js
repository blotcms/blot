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

  for (const filePath of candidates) {
    if (await present(blogID, filePath)) return filePath;
  }
}

// Resolves to the path on disk which names the same file ignoring case
// ("/Posts/a.txt" for an entry at "/posts/a.txt"), or to nothing if there
// is none. An error other than a missing path is thrown.
async function presentIgnoringCase(blogID, path) {
  try {
    return await storage.resolveCaseInsensitive(blogID, path);
  } catch (err) {
    if (err.code === "ENOENT") return;
    throw err;
  }
}

// A safety valve: a run which finds more than this many ghosts, and more
// than this share of the blog's entries, drops none of them and reports
// them instead. Losing that many files at once is far more likely to be a
// bug here or in the folder's index than something a sync missed, and a
// wrong drop unpublishes posts.
const MAX_DROPS = 10;
const MAX_DROP_SHARE = 0.1;

// The purpose of this script was to resolve an issue with entries having
// path properties that were not equal to the location of the file on disk
// if the file system is case sensitive.
// Entries.each reads one full entry (content included) at a time, but for
// a blog with very large posts the string of already-processed entries can
// pile up in memory faster than V8 gets a chance to reclaim it. Yielding to
// the event loop every YIELD_EVERY entries gives it that chance, bounding
// peak memory instead of letting it climb for the length of the walk.
const YIELD_EVERY = 50;

async function main(blog) {
  let missing = [];
  const edit = [];
  const mismatched = [];
  const report = [];
  let count = 0;
  let checked = 0;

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

    checked++;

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
      edit.push({ oldPath: _entry.path, path: path });
    } else if (!path) {
      // The file is on disk under a different case, e.g. the entry is at
      // "/posts/a.txt" and the folder is "/Posts". The entry is not a ghost:
      // keep it and report the mismatch.
      const onDisk = await presentIgnoringCase(blog.id, _entry.path);
      if (onDisk) {
        mismatched.push({ id: _entry.id, path: _entry.path, onDisk });
        return done();
      }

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

  // Kept, not repaired, and logged rather than reported: a report row would
  // put the blog in the sync digest, and flush its cache, every hour until
  // someone renamed the folder
  if (mismatched.length) {
    console.warn(
      "Fix: entry-ghosts:",
      blog.id,
      `kept ${mismatched.length} entries whose folder differs in case on disk, e.g.`,
      mismatched[0].path,
      "is",
      mismatched[0].onDisk
    );
  }

  if (!missing.length && !edit.length) return;

  const tooMany =
    missing.length > MAX_DROPS && missing.length > checked * MAX_DROP_SHARE;

  if (tooMany) {
    console.error(
      "Fix: entry-ghosts:",
      blog.id,
      `refused to drop ${missing.length} of ${checked} entries whose files are missing`
    );
    report.push([
      "TOO_MANY_MISSING",
      {
        missing: missing.length,
        entries: checked,
        sample: missing.slice(0, 5).map((item) => item.path),
      },
    ]);
    missing = [];
  }

  // One row per repair, like the other checks, so the report's length
  // is the number of repairs.
  missing.forEach(function (item) {
    report.push(["MISSING", item]);
  });

  edit.forEach(function (item) {
    report.push(["CASE", item]);
  });

  for (const item of edit) {
    await Entry.set(blog.id, item.oldPath, { path: item.path });
  }

  for (const item of missing) {
    const dropID = item.id && item.id !== item.path ? item.id : item.path;
    await Entry.drop(blog.id, dropID);
  }

  return report;
}

module.exports = main;
