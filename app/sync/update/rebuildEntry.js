const Entry = require("../../models/entry");
const build = require("../../build");
const buildFlags = require("../../build/flags");
const stalledBuilds = require("./stalledBuilds");
const storeBuildFlags = require("./storeBuildFlags");
const folderPostSource = require("./folderPostSourceFolder");

// Rebuilds an existing entry from its source file and stores the result,
// without touching anything else about the sync: no dropping, no previews,
// no dependents. Callers decide what an error means (rebuildDependents drops
// entries whose source is gone; scripts/entry/rebuild-all.js leaves them).
//
// entry is the stored entry. A folder post lives at a plus-stripped path that
// does not exist on disk (e.g. the aggregate for /album+ is stored at /album),
// so it is rebuilt through its source folder; otherwise build() would fail
// with ENOENT/WRONGTYPE for a perfectly valid aggregate.
module.exports = async function rebuildEntry(blog, entry) {
  const folderSource = folderPostSource(entry);
  const buildPath = folderSource || entry.path;

  const { result: updated, flags } = await buildFlags.collect(() =>
    stalledBuilds(blog, buildPath, () => build(blog, buildPath))
  );

  // What the build found replaces the file's build flags, so a rebuild for
  // an image which has arrived clears its BROKEN_IMAGE. A folder post's
  // flags have no one file to go on (see set.js).
  if (!folderSource) await storeBuildFlags(blog.id, entry.path, flags);

  if (folderSource && updated.metadata && updated.metadata._sourcePaths) {
    delete updated.metadata._sourcePaths;
  }

  return Entry.set(blog.id, updated.path || entry.path, updated);
};
