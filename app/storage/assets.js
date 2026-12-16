const config = require("../config");
const ensure = require("../helper/ensure");
const fs = require("fs-extra");
const crypto = require("crypto");
const { pipeline } = require("stream/promises");
const { Readable } = require("stream");
const { join, dirname, resolve, relative, sep } = require("path");
const s3 = require("./s3");
const { check } = require("./folder/guard");
const sendObject = require("./sendObject");
const {
  isMissing,
  isScopeName,
  walkLocal,
  createPool,
  STAGING_DIRECTORY,
} = require("./util");

// Every per-blog generated asset (thumbnails, image cache, converter output,
// avatars, template uploads, ...) lives in the storage bucket (config.storage),
// keyed {blogID}/{relPath}. This module is the single choke point for
// reading, writing, deleting, listing and serving those objects.
//
// Callers name a file by (blogID, relPath), where relPath is relative to the
// blog's asset directory, e.g. "_thumbnails/{uuid}/small.jpg". A leading "/"
// is allowed (so req.baseUrl + req.path can be passed straight in) and is
// ignored. Every relPath goes through the same escape guard as path().
//
// The assets scope is exactly a blog's top-level directories whose names
// start with "_" (_thumbnails, _image_cache, _assets, ...). Any other
// relPath, such as "folder/a.txt", is rejected by every write and delete
// below and is a miss (NotFoundError, or false from exists) for every read,
// and the whole-scope operations (walk, list of the blog root, removeAll) only
// see those directories: the rest of {blogID}/ in the bucket (the blog's
// folder content, later possibly git/) is not this module's to read, list or
// delete.
//
// Tools that insist on writing to a local path themselves (sharp's toFile,
// pandoc --extract-media, puppeteer) write to path(blogID, relPath), which is
// a staging path under the app's tmp directory, and then call
// commit(blogID, relPath) once the file or directory is complete. commit
// uploads it and deletes the staged copy, so nothing is kept locally: read it
// back with read(), createReadStream() or ensureLocal(). Everything else uses
// write() or writeFrom(), which stage and commit the same way. See README.

// The one signal for "no such file", whatever the backend. It carries
// code "ENOENT" so existing err.code checks keep working.
class NotFoundError extends Error {
  constructor(message) {
    super(message || "Not found");
    this.name = "NotFoundError";
    this.code = "ENOENT";
    this.status = 404;
  }
}

// Where tools stage files before they are committed. It is under the tmp
// directory, so it is on the instance store and is pruned with it (see
// app/scheduler/prune-tmp.js, which gives it a far longer life than a build).
function stagingRoot() {
  return join(config.tmp_directory, STAGING_DIRECTORY);
}

function root(blogID) {
  ensure(blogID, "string");

  if (!blogID)
    throw new Error("storage/assets: blogID must be a non-empty string");

  const base = stagingRoot();
  const directory = join(base, blogID);

  // A blogID which is a path (or ".."), not a name
  if (dirname(directory) !== base) {
    throw new Error("storage/assets: invalid blogID: " + blogID);
  }

  return directory;
}

// Thrown for a relPath outside the assets scope.
class OutOfScopeError extends Error {
  constructor(message) {
    super(message);
    this.name = "OutOfScopeError";
    this.code = "EOUTOFSCOPE";
  }
}

// Builds an absolute local staging path for a file in a blog's asset
// directory. With no segments (or segments which resolve to the directory
// itself) this returns the blog's staging directory. Throws if the joined path
// would resolve outside of it (e.g. a segment of "../"), or if it isn't under
// one of the directories of the assets scope: its first segment must start
// with "_".
function path(blogID, ...segments) {
  const base = root(blogID);

  if (!segments.length) return base;

  const full = join(base, ...segments);

  if (full !== base && full.indexOf(base + sep) !== 0) {
    throw new Error(
      "storage/assets: path escapes blog's asset directory: " +
        segments.join("/")
    );
  }

  const rel = relative(base, full);

  if (rel && !isScopeName(rel)) {
    throw new OutOfScopeError(
      'storage/assets: not in the assets scope (the first segment must start with "_"): ' +
        segments.join("/")
    );
  }

  return full;
}

function strip(relPath) {
  ensure(relPath, "string");
  return relPath.replace(/^\/+/, "");
}

function notFound(blogID, relPath, err) {
  const error = new NotFoundError(
    "storage/assets: not found: " + blogID + "/" + strip(relPath)
  );
  if (err) error.cause = err;
  return error;
}

// For the read-style functions: a relPath outside the assets scope names
// something which isn't an asset, so it's a miss (NotFoundError) rather than
// an error. Callers like the Transformer probe arbitrary paths here before
// falling back to the blog's folder.
function inScope(blogID, relPath) {
  try {
    path(blogID, relPath);
  } catch (err) {
    if (err instanceof OutOfScopeError) throw notFound(blogID, relPath, err);
    throw err;
  }
}

// Where objects downloaded for ensureLocal are cached, under the tmp directory
const DOWNLOAD_DIRECTORY = "storage-assets";

// How many files of a directory are uploaded at once
const COMMIT_CONCURRENCY = 8;

// relPath normalised to the form used in keys: relative to the blog's asset
// directory, "/"-separated, with no leading slash, and "" for the directory
// itself. Throws if relPath escapes the directory.
function normalise(blogID, relPath) {
  return relative(root(blogID), path(blogID, relPath)).split(sep).join("/");
}

function keyFor(blogID, relPath) {
  return s3.key(blogID, normalise(blogID, relPath));
}

// Runs an S3 call, turning "no such object" into a NotFoundError
async function fromS3(blogID, relPath, fn) {
  try {
    return await fn();
  } catch (err) {
    if (s3.isNotFound(err)) throw notFound(blogID, relPath, err);
    throw err;
  }
}

// The public CDN URL of an asset. Names are used as given; callers which
// URL-encode their filenames encode them before passing them in.
function url(blogID, relPath) {
  path(blogID, relPath);
  return config.cdn.origin + "/" + blogID + "/" + strip(relPath);
}

// Uploads one staged file and deletes it. A file which has already gone was
// taken by a commit of a directory which held it too, so there's nothing to do.
async function uploadAndRemove(blogID, file) {
  try {
    await s3.upload(blogID, file.rel, file.local);
  } catch (err) {
    if (err.code === "ENOENT") return;
    throw err;
  }

  // Not deleting it only leaves it for the tmp pruner
  await fs.remove(file.local).catch(function () {});
}

// Removes the directories a commit emptied, best-effort. A blog's top-level
// directories (_thumbnails, _assets, ...) are shared by every build of the
// blog, and a tool may have just created one to write into, so they stay
// (the pruner removes them when they've been empty a while); anything deeper
// is removed only if nothing is in it.
async function removeEmptyDirectories(blogID, rels) {
  const directories = new Set();

  rels.forEach(function (rel) {
    const parts = rel.split("/").slice(0, -1);

    while (parts.length >= 2) {
      directories.add(parts.join("/"));
      parts.pop();
    }
  });

  const deepestFirst = Array.from(directories).sort(function (a, b) {
    return b.split("/").length - a.split("/").length;
  });

  for (let i = 0; i < deepestFirst.length; i++) {
    await fs.rmdir(path(blogID, deepestFirst[i])).catch(function () {});
  }
}

// Called after a file (or directory tree) has been written to
// path(blogID, relPath) by a tool that needed a local path. Uploads the file
// (every file, for a directory) and then deletes exactly the files it
// uploaded from staging, leaving any other file in the same directory alone.
// If an upload fails, the staged files are deleted and the error thrown.
// Nothing existing at relPath (e.g. a converter whose document had no media)
// is not an error.
async function commit(blogID, relPath) {
  const local = path(blogID, relPath);
  const rel = normalise(blogID, relPath);
  let stat;

  // A build for a sync whose folder lock was seized or lost uploads nothing
  // (folder/guard.js), and leaves nothing staged
  try {
    check(blogID);
  } catch (err) {
    await fs.remove(local).catch(function () {});
    throw err;
  }

  try {
    stat = await fs.stat(local);
  } catch (err) {
    if (isMissing(err)) return;
    throw err;
  }

  const files = [];

  if (!stat.isDirectory()) {
    files.push({ rel: rel, local: local });
  } else {
    for await (const file of walkLocal(local)) {
      files.push({
        rel: rel ? rel + "/" + file : file,
        local: join(local, file),
      });
    }
  }

  const pool = createPool(COMMIT_CONCURRENCY);

  try {
    for (let i = 0; i < files.length; i++) {
      await pool.add(uploadAndRemove.bind(null, blogID, files[i]));
    }

    await pool.drain();
  } catch (err) {
    // add() rejects as soon as an earlier upload has failed. Wait for the
    // uploads still running to settle before failing, so none are left in
    // flight once the caller has been told, then clean up staging. The first
    // error is the one thrown.
    await pool.drain().catch(function () {});
    await Promise.all(
      files.map(function (f) {
        return fs.remove(f.local).catch(function () {});
      })
    );
    await removeEmptyDirectories(
      blogID,
      files.map(function (f) {
        return f.rel;
      })
    );

    throw err;
  }

  await removeEmptyDirectories(
    blogID,
    files.map(function (f) {
      return f.rel;
    })
  );
}

// Writes a Buffer or string to the bucket.
async function write(blogID, relPath, data) {
  await fs.outputFile(path(blogID, relPath), data);
  await commit(blogID, relPath);
}

// Copies (or, with move: true, moves) a local file into the bucket,
// replacing any object already at relPath.
async function writeFrom(blogID, relPath, srcPath, options) {
  options = options || {};

  const destination = path(blogID, relPath);

  await fs.ensureDir(dirname(destination));

  if (options.move) await fs.move(srcPath, destination, { overwrite: true });
  else await fs.copy(srcPath, destination);

  await commit(blogID, relPath);
}

async function read(blogID, relPath) {
  inScope(blogID, relPath);

  return fromS3(blogID, relPath, async function () {
    const data = await s3.get(keyFor(blogID, relPath));
    return Buffer.from(await data.Body.transformToByteArray());
  });
}

async function exists(blogID, relPath) {
  try {
    inScope(blogID, relPath);
  } catch (err) {
    if (err instanceof NotFoundError) return false;
    throw err;
  }

  return !!(await s3.head(keyFor(blogID, relPath)));
}

// exists(), remembering a yes in this process for an hour: for the build's
// checks that a cached result's files are still stored, which ask about the
// same files on every rebuild of an entry (the image converter's _assets and
// bookmark screenshots; the image cache and thumbnails don't ask, and leave
// a lost file to the sweep: storage/sweep/generated.js). Safe because every routine
// removal of generated assets (the sweep, a cache wipe) deletes the cache
// entry naming them first, so nothing asks about them afterwards. The one
// exception is a bookmark screenshot, which has no cache entry: the sweep
// deletes it once nothing has referenced it for hours, so a remembered yes
// can only outlive that by the accepted gap in storage/sweep/generated.js.
// A no is never remembered.
const EXISTS_TTL_MS = 60 * 60 * 1000;
const EXISTS_MAX = 20000;
const existing = new Map();

async function existsRecently(blogID, relPath) {
  const key = blogID + "\0" + relPath;
  const at = existing.get(key);

  if (at !== undefined && Date.now() - at < EXISTS_TTL_MS) return true;
  existing.delete(key);

  const found = await exists(blogID, relPath);

  if (found) {
    existing.set(key, Date.now());
    // Map keeps insertion order: drop the oldest
    if (existing.size > EXISTS_MAX)
      existing.delete(existing.keys().next().value);
  }

  return found;
}

// Names of the immediate children of a directory, or [] if it doesn't exist.
// An empty relDir is the blog's root, where only the names which start with
// "_" (the assets scope) are listed.
async function list(blogID, relDir) {
  const rel = normalise(blogID, relDir || "");
  const prefix = blogID + "/" + (rel ? rel + "/" : "");
  const found = new Set();

  for await (const entry of s3.listEntries(prefix, "/")) {
    const name = (entry.key || entry.prefix)
      .slice(prefix.length)
      .replace(/\/$/, "");

    // a "folder" placeholder object is the prefix itself
    if (name) found.add(name);
  }

  const names = Array.from(found).sort();

  // At the blog's root only the assets scope's directories are listed
  return rel ? names : names.filter(isScopeName);
}

// Every file in a blog's asset scope (its top-level "_" directories), as
// relPaths with no leading slash. Other keys under {blogID}/ in the bucket
// are not listed.
async function* walk(blogID) {
  for await (const entry of walkEntries(blogID)) yield entry.relPath;
}

// As walk, with each file's last-modified time and size:
// { relPath, modified, size }
async function* walkEntries(blogID) {
  root(blogID);

  const prefix = blogID + "/";

  for await (const entry of s3.listScope(blogID)) {
    const rel = entry.key.slice(prefix.length);

    if (rel && !/\/$/.test(rel))
      yield { relPath: rel, modified: entry.modified, size: entry.size };
  }
}

// A stream of the file's bytes, which errors with NotFoundError if there's no
// such file. The object is opened only when the stream is first read, so a
// caller can queue many streams without holding connections open.
function createReadStream(blogID, relPath) {
  // Throws if relPath tries to leave the blog's asset directory
  const objectKey = keyFor(blogID, relPath);
  let source;
  let started = false;
  const stream = new Readable({
    read: function () {
      if (!started) {
        started = true;
        open().then(attach, function (err) {
          stream.destroy(err);
        });
      } else if (source) {
        source.resume();
      }
    },
    destroy: function (err, callback) {
      if (source) source.destroy();
      callback(err);
    },
  });

  function attach(body) {
    if (stream.destroyed) return body.destroy();

    source = body;
    body.on("data", function (chunk) {
      if (!stream.push(chunk)) body.pause();
    });
    body.on("end", function () {
      stream.push(null);
    });
    body.on("error", function (err) {
      stream.destroy(err);
    });
  }

  function open() {
    return fromS3(blogID, relPath, async function () {
      return (await s3.get(objectKey)).Body;
    });
  }

  return stream;
}

const downloads = new Map();

// Downloads an object into the cache under the app's tmp directory and
// resolves to its path. A cached copy is reused while it is at least as new
// as the object. The file appears in the cache only once complete, so
// concurrent callers never see part of it.
async function download(blogID, relPath) {
  const rel = normalise(blogID, relPath);
  const objectKey = s3.key(blogID, rel);
  const destination = join(
    config.tmp_directory,
    DOWNLOAD_DIRECTORY,
    blogID,
    rel
  );

  const info = await s3.head(objectKey);

  if (!info) throw notFound(blogID, relPath);

  try {
    const cached = await fs.stat(destination);

    if (
      cached.size === info.size &&
      cached.mtimeMs >= (info.modified ? info.modified.getTime() : 0)
    ) {
      return destination;
    }
  } catch (err) {
    if (!isMissing(err)) throw err;
  }

  if (downloads.has(destination)) return downloads.get(destination);

  const attempt = (async function () {
    // The tmp directory is pruned, which can remove the directory between
    // creating it and writing into it
    for (let tries = 1; ; tries++) {
      const temporary =
        destination + "." + crypto.randomBytes(6).toString("hex") + ".download";

      try {
        await fs.ensureDir(dirname(destination));
        const data = await s3.get(objectKey);
        await pipeline(data.Body, fs.createWriteStream(temporary));
        await fs.rename(temporary, destination);
        return destination;
      } catch (err) {
        await fs.remove(temporary).catch(function () {});

        if (s3.isNotFound(err)) throw notFound(blogID, relPath, err);
        if (err.code === "ENOENT" && tries < 3) continue;
        throw err;
      }
    }
  })();

  downloads.set(destination, attempt);

  try {
    return await attempt;
  } finally {
    downloads.delete(destination);
  }
}

// Resolves to an absolute local path which holds the file, for callers which
// need a real file (hashing, sharp input). The caller must not modify or
// delete it. The object is downloaded to a cache in the tmp directory, which
// is not where path() stages files and is pruned with the rest of tmp.
async function ensureLocal(blogID, relPath) {
  inScope(blogID, relPath);

  return download(blogID, relPath);
}

// Serves the object like res.sendFile would serve the file (see
// sendObject.js)
async function serveS3(req, res, blogID, relPath, options) {
  const rel = normalise(blogID, relPath);

  if (!rel) throw notFound(blogID, relPath);

  if (
    options.dotfiles === "ignore" &&
    rel.split("/").some(function (segment) {
      return segment.charAt(0) === ".";
    })
  ) {
    throw notFound(blogID, relPath);
  }

  return sendObject(req, res, s3.key(blogID, rel), options, {
    notFound: function (err) {
      return notFound(blogID, relPath, err);
    },
    label:
      "[storage/assets] s3 stream failed blog=" +
      blogID +
      " path=" +
      strip(relPath),
  });
}

// Sends an asset as the response, the way res.sendFile would send a file:
// Range, If-None-Match and If-Modified-Since are passed to S3, and the status
// (200, 206, 304, 416), validators and caching headers are set from its
// answer. Rejects with NotFoundError if the asset doesn't exist so callers can
// fall through or send a 404.
//   maxAge     milliseconds or an ms string, e.g. "1y"
//   immutable  adds the immutable Cache-Control directive
//   headers    extra response headers (they win over the defaults)
//   dotfiles   "allow" (default) or "ignore" to treat dotfiles as missing
async function serve(req, res, blogID, relPath, options) {
  // Throws if relPath tries to leave the blog's asset directory. A path
  // outside the assets scope (e.g. /blog_x/folder/a.txt on the CDN) is not an
  // asset, so it's a plain miss whatever is in the bucket.
  inScope(blogID, relPath);

  return serveS3(req, res, blogID, relPath, options || {});
}

// Removes a file or a whole directory, from the bucket and from staging if a
// tool left anything there. A missing path is not an error.
async function remove(blogID, relPath) {
  const local = path(blogID, relPath);

  // An empty relPath would be a scope-wide delete, which only removeAll does
  if (resolve(local) === resolve(root(blogID))) {
    throw new Error(
      "storage/assets: remove needs a path inside the blog's asset directory"
    );
  }

  // Nor does it delete anything (folder/guard.js)
  check(blogID);

  await fs.remove(local).catch(function () {});
  await s3.remove(keyFor(blogID, relPath));
}

// Removes a blog's entire asset scope: the {blogID}/_*/ prefixes in the
// bucket only, nothing else under {blogID}/ (blog deletion removes the folder
// scope separately once it exists). This is only used by blog deletion. A
// bucket failure is never swallowed: the bucket is publicly
// readable for blog_* keys, so a delete which silently failed would leave a
// deleted blog's assets on the CDN. The error goes to the caller (blog
// deletion), which reports it and can be retried. Anything the blog has in
// staging or in the download cache goes too, best-effort; the realpath check
// which guarded the deletion of a blog's directory on disk still applies to
// the staging directory.
async function removeAll(blogID) {
  const folder = root(blogID);

  await s3.removeScope(blogID);

  let realpathToFolder;

  try {
    realpathToFolder = await fs.realpath(folder);
  } catch (err) {
    // Nothing was staged for this blog
    if (err.code !== "ENOENT") throw err;
  }

  if (realpathToFolder) {
    const realpathToRoot = await fs.realpath(stagingRoot());

    if (realpathToFolder.indexOf(realpathToRoot + sep) !== 0) {
      throw new Error("Could not safely remove directory: " + folder);
    }

    await removeStaging(blogID, realpathToFolder);
  }

  await fs
    .remove(join(config.tmp_directory, DOWNLOAD_DIRECTORY, blogID))
    .catch(function () {});
}

// A build still running for the blog can write into its staging directory
// while it is removed, and fs.remove then fails (ENOTEMPTY when a file lands
// between its listing and the rmdir). The bucket is already cleared by then,
// so a failure here must not fail the blog's deletion: try again once, then
// log what is left.
async function removeStaging(blogID, directory) {
  try {
    await fs.remove(directory);
  } catch (err) {
    try {
      await fs.remove(directory);
    } catch (err) {
      console.error(
        "storage: could not remove the staging directory of",
        blogID,
        err
      );
    }
  }
}

module.exports = {
  NotFoundError,
  path,
  url,
  commit,
  write,
  writeFrom,
  read,
  exists,
  existsRecently,
  list,
  walk,
  walkEntries,
  createReadStream,
  ensureLocal,
  serve,
  remove,
  removeAll,
};
