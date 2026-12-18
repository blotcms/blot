const dependents = require("./dependents");
const Entry = require("../../models/entry");
const Preview = require("./preview");
const isPreview = require("./drafts").isPreview;
const isDraft = require("./drafts").isDraft;
const isStrayPreview = require("./drafts").isStrayPreview;
const blogFolder = require("../../clients/folder");
const TOO_LARGE = "TOO_LARGE";
const isHidden = require("../../build/prepare/isHidden");
const build = require("../../build");
const pathNormalizer = require("../../helper/pathNormalizer");
const makeSlug = require("../../helper/makeSlug");
const path = require("path");
const folder = require("../../storage/folder");
const postSourceSize = require("../../build/converters/post-source-size");
const buildFlags = require("../../build/flags");
const stalledBuilds = require("./stalledBuilds");
const storeBuildFlags = require("./storeBuildFlags");
const isUnsafeFolderPostPreview = require("./isUnsafeFolderPostPreview");
const folderPostSourceFolder = require("./folderPostSourceFolder");
const isRedisUnavailableError =
  require("../../helper/redisUnavailable").isRedisUnavailableError;

const basename = (path.posix || path).basename;

const noop = () => {};

// The set of paths whose dependents still need a rebuild (./dependents.js).
// A path is added before Entry.set, so a sync killed after saving its entry
// (a deploy) leaves it there, and a later sync rebuilds its dependents even
// though the entry comes out unchanged.
const dependentsPendingKey = dependents.pendingKey;

// Where to look for the entries which depend on path: the path itself and,
// for a file in a "+" folder, the folder post's entry path
function targetsOf(path, multiInfo) {
  const targets = [path];

  if (multiInfo && multiInfo.entryPath)
    targets.push(pathNormalizer(multiInfo.entryPath));

  return targets.map(pathNormalizer).filter(function (value, index, array) {
    return array.indexOf(value) === index;
  });
}

function isPublic(path) {
  const normalizedPath = pathNormalizer(path).toLowerCase();
  return (
    // blot specific rule not to turn files inside
    // a folder called public into blog posts
    normalizedPath.startsWith("/public/") ||
    // blot specific rule to ignore files and folders
    // whose name begins with an underscore
    normalizedPath.includes("/_") ||
    // convention to ingore dotfiles or folders
    normalizedPath.includes("/.") ||
    // textbundle asset files
    normalizedPath.includes(".textbundle/assets/")
  );
}

function isTemplate(path) {
  return pathNormalizer(path).toLowerCase().startsWith("/templates/");
}

// Whether an update of path can change the templates in the folder: a file
// inside the templates folder, or the folder itself or its only ancestor, the
// root (either may have been removed or renamed, taking every template in it)
function isTemplatePath(path) {
  const normalized = pathNormalizer(path).toLowerCase();
  return (
    isTemplate(path) ||
    normalized === "/templates" ||
    normalized === "/" ||
    normalized === ""
  );
}

// Sets one source's flags on a file (models/file/flags.js). A failure is
// ignored, as a failed clear of the ignored record is: flags are a report,
// and must never fail a sync.
async function setFlags(blogID, sourcePath, source, list) {
  try {
    await folder.setFlags(blogID, sourcePath, source, list);
  } catch (err) {}
}

// Flags a post source over its size limit (models/file/flags.js), with its
// size and the limit. A failure is ignored, as the ignored record's is.
async function flagTooLarge(blogID, sourcePath) {
  try {
    const stat = await folder.stat(blogID, sourcePath);

    if (stat.isDirectory) return;

    await folder.setFlags(blogID, sourcePath, "build", [
      {
        code: "POST_TOO_LARGE",
        size: stat.size,
        limit: postSourceSize.limitForPath(sourcePath).bytes,
      },
    ]);
  } catch (err) {}
}

async function dropEntryAndPreview(blogID, targetPath) {
  targetPath = pathNormalizer(targetPath);

  let entry;

  try {
    entry = await Entry.get(blogID, targetPath);
  } catch (err) {
    // A failed read is not a missing entry: dropping nothing would lose the
    // deletion, so pass on a Redis outage.
    if (isRedisUnavailableError(err)) throw err;
    return;
  }

  if (!entry) return;

  const skipPreview = isUnsafeFolderPostPreview(targetPath, entry.html);

  await Entry.drop(blogID, targetPath);

  if (entry.draft && !isHidden(targetPath) && !skipPreview) {
    await Preview.remove(blogID, targetPath);
  }
}

// When a "+" folder can no longer build an aggregate (its files are gone,
// it was replaced by a file, ...), the previously published entry at the
// plus-stripped path is stale and should be dropped - but only when that
// entry really is this folder's aggregate. A plain "/post.md+" file must
// not unpublish an unrelated "/post.md" sibling. Throws finalErr, if there
// is one, unless it dropped the aggregate.
async function dropStaleAggregate(blog, multiInfo, finalErr) {
  if (multiInfo) {
    let existing;
    let getErr;

    try {
      existing = await Entry.get(blog.id, multiInfo.entryPath);
    } catch (err) {
      getErr = err;
    }

    if (!existing && getErr && isRedisUnavailableError(getErr)) throw getErr;

    const sourceFolder = folderPostSourceFolder(existing);
    if (
      sourceFolder &&
      pathNormalizer(sourceFolder) === pathNormalizer(multiInfo.folderPath)
    ) {
      return dropEntryAndPreview(blog.id, multiInfo.entryPath);
    }
  }

  if (finalErr) throw finalErr;
}

// state.unchanged is set when the build stored exactly the entry that was
// already there (see Entry.set's changed), so nothing derived from it differs
//
// turn is the update's turn in the sync's sequence (./sequence.js), if it has
// one: only the build runs outside it, so several files build at once while
// all the rest stays in order.
async function buildAndSet(blog, path, multiInfo, state, track, turn) {
  let entry;

  // A placeholder's bytes aren't the file's (Blot couldn't fetch it), so it
  // is not a post: building it would publish an empty one
  if (!multiInfo && (await folder.isPlaceholder(blog.id, path))) {
    return dropEntryAndPreview(blog.id, path);
  }

  let found;

  // A file in a "+" folder builds the whole folder post, so its attempts
  // are counted against the folder, whichever file changed
  const attemptsPath = multiInfo ? multiInfo.folderPath : path;

  function buildIt() {
    return buildFlags.collect(() =>
      stalledBuilds(blog, attemptsPath, () => build(blog, path))
    );
  }

  try {
    if (turn) {
      // A file whose last build crashed or stalled builds alone, so a repeat
      // is blamed on it and not on whatever else was building
      const alone = (await stalledBuilds.attempts(blog, attemptsPath)) > 0;

      ({ result: entry, flags: found } = await turn.outside(buildIt, {
        alone,
      }));
    } else {
      ({ result: entry, flags: found } = await buildIt());
    }
  } catch (err) {
    if (err && err.code === "WRONGTYPE") {
      await setFlags(blog.id, path, "build", []);
      await Entry.drop(blog.id, path);
      return dropStaleAggregate(blog, multiInfo);
    }

    if (err && err.code === TOO_LARGE) {
      // If this file was previously published as a draft, Preview.write
      // already dropped a companion .preview.html into the user's folder.
      // Mirror the cleanup in app/sync/update/drop.js so we don't leave an
      // orphaned preview behind now that the source can't become a post.
      let is_draft;

      try {
        is_draft = await isDraft(blog.id, path);
      } catch (draftErr) {}

      // Not waited for, and a failure is ignored
      if (is_draft) Preview.remove(blog.id, path).catch(noop);

      // An oversized source inside a "+" folder aborts the whole
      // aggregate build, so drop the now-stale synthesized entry too.
      await Entry.drop(blog.id, path);
      // In a "+" folder the oversized source may not be the file that changed
      await flagTooLarge(blog.id, err.sourcePath || path);
      return dropStaleAggregate(blog, multiInfo);
    }

    // A "+" folder whose plus-stripped path is a real sibling file (e.g.
    // "/article.md+" beside "/article.md") is not aggregated - the file keeps
    // its own entry.
    if (err && err.code === "PLUS_PATH_COLLISION") return;

    // EMPTY / TOO_MANY_FILES only fire for a genuine directory, so an empty
    // folder is just "nothing to publish" - not an error to propagate.
    if (err && ["EMPTY", "TOO_MANY_FILES"].indexOf(err.code) !== -1)
      return dropStaleAggregate(blog, multiInfo);

    // ENOTDIR / ENOENT can also come from a plain "+"-suffixed file whose
    // stripped path is a valid sibling; keep the error unless we cleaned up a
    // real aggregate.
    if (err && ["ENOTDIR", "ENOENT"].indexOf(err.code) !== -1)
      return dropStaleAggregate(blog, multiInfo, err);

    // The file can't be published: say why on the file itself
    const failed = buildFlags.fromError(err);
    if (failed && !multiInfo) await setFlags(blog.id, path, "build", [failed]);

    throw err;
  }

  let sourcePaths = [];

  if (entry.metadata && Array.isArray(entry.metadata._sourcePaths)) {
    sourcePaths = entry.metadata._sourcePaths
      .map(pathNormalizer)
      .filter(Boolean);
  }

  const dropTargets = sourcePaths
    .filter(function (sourcePath) {
      return sourcePath !== entry.path;
    })
    .filter(function (value, index, array) {
      return array.indexOf(value) === index;
    });

  for (const target of dropTargets) {
    await dropEntryAndPreview(blog.id, target);
  }

  if (entry.metadata && entry.metadata._sourcePaths)
    delete entry.metadata._sourcePaths;

  // Already pending, and not recorded by this sync: an earlier sync saved
  // its entry and was killed (or failed) before rebuilding its dependents
  state.pending = true;
  state.wasPending = await dependents.markPending(
    blog.id,
    path,
    targetsOf(path, multiInfo),
    track
  );

  const result = await Entry.set(blog.id, entry.path, entry);

  // A build during which another file of the sync was saved or dropped may
  // have read that file as it was, so its entry isn't known to be built from
  // the new files: leave it to the rebuild at the end of the sync
  if (!turn || !turn.overlapped) dependents.saved(track, entry.path);

  // Only a plain published entry: dropping other sources changed
  // something, and a draft rewrites its preview file
  state.unchanged =
    !!result && result.changed === false && !dropTargets.length && !entry.draft;

  // A successful build clears the build's flags (models/file/flags.js) on
  // the entry's path and, for a folder post, on each of its sources, so one
  // shrunk back under the size limit loses POST_TOO_LARGE. A single file
  // gets what this build found instead. A folder post's flags
  // have no one file to go on, so they are dropped for now.
  await Promise.all(
    [entry.path].concat(sourcePaths).map(function (sourcePath) {
      const own = !multiInfo && sourcePath === entry.path;

      return storeBuildFlags(blog.id, sourcePath, own ? found : []);
    })
  );

  const syntheticKeys = new Set();

  const slugToken = makeSlug(
    entry.slug || entry.metadata.title || entry.title || ""
  );
  if (slugToken) {
    syntheticKeys.add(`/__wikilink_slug__/${slugToken}`);
  }

  const filenameToken = entry.path ? basename(entry.path) : "";
  if (filenameToken) {
    syntheticKeys.add(`/__wikilink_filename__/${filenameToken}`);
  }

  // An unchanged entry has the same slug and file name, and the same
  // contentHash, so the same source bytes: what depends on it would build
  // the same, unless an earlier sync was killed before rebuilding it
  // Stored now, before the steps below which may throw
  if (!state.unchanged || state.wasPending) {
    state.syntheticKeys = Array.from(syntheticKeys);
    await dependents.addTargets(blog.id, path, state.syntheticKeys);
  }

  // A draft folder post outside /drafts/ would write "/album.html"
  // and could clobber a real sibling source file, so skip the
  // filesystem preview there (still viewable via the draft URL).
  if (
    entry.draft &&
    !isHidden(entry.path) &&
    !isUnsafeFolderPostPreview(entry.path, entry.html)
  ) {
    await Preview.write(blog.id, entry.path);
  }
}

// track is the sync's dependents tracker (./dependents.js), which the rebuild
// at the end of the sync reads. turn is the caller's turn in the sync's
// sequence (./sequence.js), which lets the build overlap others'; without
// one the build runs inline.
module.exports = async function set(blog, path, track, turn) {
  // if typeof blog is not object, return error
  if (typeof blog !== "object") {
    throw new Error("sync.set: blog must be an object");
  }

  // if typeof path is not string, return error
  if (typeof path !== "string") {
    throw new Error("sync.set: path must be a string");
  }

  path = pathNormalizer(path);

  const multiInfo = build.findMultiFolder(path);
  // unchanged: the build stored exactly the entry already there
  // pending: path was added to the dependents-pending set, to remove once
  //          its dependents are rebuilt
  // wasPending: it was already there, left by a sync that was killed
  // syntheticKeys: the entry's wikilink keys, whose dependents are rebuilt
  //          too
  const state = {
    unchanged: false,
    pending: false,
    wasPending: false,
    syntheticKeys: null,
  };
  let ignoring = false;

  const is_preview = await isPreview(blog.id, path);

  // A draft's preview left behind when its drafts folder was renamed is
  // removed, through the client, so it goes from the remote too (a Git
  // repository, a Dropbox folder). A failure leaves it, as it was before.
  if (is_preview && (await isStrayPreview(blog.id, path))) {
    try {
      await blogFolder.remove(blog, path);
    } catch (err) {
      if (isRedisUnavailableError(err)) throw err;
      console.log("Could not remove stray preview", blog.id, path, err);
    }
  }

  if (isPublic(path)) {
    // The file is public. Its name begins
    // with an underscore, or it's inside a folder
    // whose name begins with an underscore. It should
    // therefore not be a blog post.
    ignoring = true;
    await Entry.drop(blog.id, path);
  } else if (!isTemplate(path) && !is_preview) {
    // This file should become a blog post or page!
    await buildAndSet(blog, path, multiInfo, state, track, turn);
  }

  // Resolves to { changed: false } when the file built exactly the
  // entry already stored, so the caller need not purge the blog's pages
  if (state.unchanged && !state.wasPending && !ignoring) {
    await dependents.clearPending(
      blog.id,
      path,
      targetsOf(path, multiInfo),
      track
    );
    return { changed: false };
  }

  const targets = targetsOf(path, multiInfo);

  // Rebuilt once, when the sync ends (./dependents.js drain)
  await dependents.record(
    blog.id,
    path,
    targets.concat(state.syntheticKeys || []),
    track,
    { started: state.pending }
  );
};

module.exports.isTemplatePath = isTemplatePath;
module.exports.dependentsPendingKey = dependentsPendingKey;
