const config = require("../../config");
const ensure = require("../../helper/ensure");
const pathNormalizer = require("../../helper/pathNormalizer");
const hashFile = require("../../helper/hashFile");
const sha1File = require("../../helper/transformer/hash");
const fs = require("fs-extra");
const crypto = require("crypto");
const { randomUUID: uuid } = require("crypto");
const { pipeline } = require("stream/promises");
const { PassThrough, Readable } = require("stream");
const { join, dirname, posix } = require("path");
const s3 = require("../s3");
const sendObject = require("../sendObject");
const contentTypeFor = require("../contentType");
const { walkLocal, createPool, FOLDER_STAGING_DIRECTORY } = require("../util");
const File = require("../../models/file");
const purgeQueue = require("../../cdn/purgeQueue");
const contentCache = require("./cache");
const { NotFoundError } = require("./errors");

// The S3 backend of storage/folder: a blog's folder is the objects under
// {blogID}/folder/ in the storage bucket, under the blog's own prefix (public
// like the rest of blog_*, except .git directories, which the bucket policy
// denies to unsigned requests), and its metadata is models/file in Redis.
// index.js sends every call here. It replaced the local-disk backend, whose
// behaviour it kept (#2258), so a comment's "as on disk" means as a
// filesystem would do it.
//
// - Metadata reads (stat, exists, list, listNames, listAll, walk,
//   resolveCaseInsensitive) come from models/file, never from ListObjectsV2.
//   Reads of bytes go through the content cache (./cache.js) on the host's
//   instance store: ensureLocal for any size, and read, createReadStream and
//   serve for files up to config.folder_cache.max_file_bytes. Bigger files
//   are streamed straight from the object.
// - Writes fill the same cache (writeThrough below): once a write is in the
//   index, the bytes it still holds locally go in under the version just
//   recorded, so the read which usually follows (a client syncs a file, the
//   build reads it) costs no GET. Best effort and only for files up to
//   max_file_bytes; a write never fails because of it.
// - Every write goes to S3 first and to the index after it succeeds, and
//   every remove deletes from S3 first and from the index after, so a crash
//   in between leaves the index behind S3, never ahead of it. The SHA-1 is
//   computed while the bytes stream to S3.
// - S3 has no directories. An explicitly made directory is a zero-byte
//   marker object {blogID}/folder/{dir}/; a directory with something in it
//   needs none. When a remove empties a directory, it gets a marker, so the
//   directory survives in S3 as it would on disk and a rebuild of the index
//   from a listing keeps it.
// - Paths are normalised as everywhere else (helper/pathNormalizer, NFC,
//   ".." clamped inside the folder). There are no links on S3, so nothing
//   here can raise ELOOP.
//
// This relies on one writer per blog at a time (the
// sync lock): the checks before a write and the index update after it are
// not atomic with the S3 call.

function noop() {}

const DEFAULT_LIMIT = 1000;

// Under config.tmp_directory: a file a tool is writing for path() and
// commit(), and a stream being written to disk before its upload. Both are
// short-lived and left to the tmp pruner if a process dies.
const STAGING_DIRECTORY = FOLDER_STAGING_DIRECTORY;
const SPOOL_DIRECTORY = "storage-folder-spool";

// Objects copied at once when a directory moves
const COPY_CONCURRENCY = 8;

const MARKER_TYPE = "application/x-directory";

function failure(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function checkBlogID(blogID) {
  ensure(blogID, "string");

  if (!blogID)
    throw new Error("storage/folder: blogID must be a non-empty string");

  if (blogID === "." || blogID === ".." || /[/\\\0]/.test(blogID)) {
    throw new Error("storage/folder: invalid blogID: " + blogID);
  }
}

// A blog path as "/a/b" ("/" for the folder itself): normalised as the local
// backend does, with ".." unable to climb out of the folder
function locate(blogID, relPath) {
  checkBlogID(blogID);

  relPath = relPath || "/";

  ensure(relPath, "string");

  if (relPath.indexOf("\0") !== -1)
    throw new Error("storage/folder: path contains a null byte");

  return posix.resolve("/", pathNormalizer(relPath) || "/");
}

function parentOf(path) {
  const i = path.lastIndexOf("/");
  return i <= 0 ? "/" : path.slice(0, i);
}

function ancestorsOf(path) {
  const parts = path.split("/").slice(1, -1);
  const result = [];

  for (let i = 1; i <= parts.length; i++)
    result.push("/" + parts.slice(0, i).join("/"));

  return result;
}

// The folder's prefix, beside the blog's generated assets ({blogID}/_*) and
// git store ({blogID}/git/), which are never listed or deleted through it
function root(blogID) {
  return blogID + "/folder/";
}

// The object of a file, or of nothing for a directory
function objectKey(blogID, path) {
  return root(blogID) + path.slice(1);
}

// Everything below a directory, its marker included
function prefixOf(blogID, path) {
  return path === "/" ? root(blogID) : objectKey(blogID, path) + "/";
}

function isRangeError(err) {
  return !!(
    err &&
    (err.name === "InvalidRange" ||
      (err.$metadata && err.$metadata.httpStatusCode === 416))
  );
}

// Runs an S3 call, turning "no such object" into a NotFoundError
async function fromS3(fn) {
  try {
    return await fn();
  } catch (err) {
    if (s3.isNotFound(err)) throw new NotFoundError(err.message);
    throw err;
  }
}

// models/file can find a name's place in a directory's order from the name
// alone, so a cursor is just the last name of the previous page
function encodeCursor(name) {
  return Buffer.from(JSON.stringify({ after: name })).toString("base64url");
}

function decodeCursor(cursor) {
  try {
    const after = JSON.parse(
      Buffer.from(String(cursor), "base64url").toString()
    ).after;
    if (typeof after === "string") return after;
  } catch (e) {}

  throw new Error("storage/folder: invalid cursor");
}

// Refuses a write where the disk would: below a file (ENOTDIR) or over a
// directory (EISDIR). Checked before the upload, so S3 never holds an object
// the index could not record.
async function checkWritable(blogID, path, kind) {
  const paths = ancestorsOf(path).concat(path);
  const records = await Promise.all(
    paths.map(function (p) {
      return File.get(blogID, p);
    })
  );

  records.slice(0, -1).forEach(function (record, i) {
    if (record && record.type !== "dir")
      throw failure("ENOTDIR", "Not a directory: " + paths[i]);
  });

  const own = records[records.length - 1];

  if (own && own.type === "dir" && kind === "file")
    throw failure("EISDIR", "Is a directory: " + path);
  if (own && own.type !== "dir" && kind === "dir")
    throw failure("EEXIST", "File exists: " + path);

  return own;
}

async function writeMarker(blogID, path) {
  await s3.putBuffer(prefixOf(blogID, path), Buffer.alloc(0), {
    contentType: MARKER_TYPE,
  });
}

// When a remove or a move has emptied a directory, it gets a marker so it
// is still there in S3, as it is in the index and would be on disk
async function keepParent(blogID, path) {
  const parent = parentOf(path);

  if (parent === "/") return;

  const page = await File.list(blogID, parent, { limit: 1 });

  if (page && !page.entries.length && page.next === null)
    await writeMarker(blogID, parent);
}

// Once a file's bytes are replaced or gone, the CDN URL they were linked at
// is queued for a purge, so Perma-Cache doesn't keep them public. Nothing
// waits for the purge itself (cdn/purgeQueue).
async function purgeCdnCopy(blogID, path, previous) {
  try {
    await purgeQueue.folderFile(blogID, path, previous);
  } catch (err) {
    console.error("storage/folder: purging the CDN copy of", path, err);
  }
}

// Resolves to the record written
async function record(blogID, path, uploaded, modified, flags) {
  const previous = await File.get(blogID, path);
  const written = {
    type: "file",
    size: uploaded.size,
    modified: modified,
    sha1: uploaded.sha1,
  };

  // A write replaces the record, so the old bytes' flags go with them
  if (flags && flags.length) written.flags = flags;

  await File.set(blogID, path, written);

  if (previous && previous.type === "file" && previous.sha1 !== written.sha1)
    await purgeCdnCopy(blogID, path, previous);

  return written;
}

async function slurp(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

// The content cache's description of a file: its key is the blog, the path
// and the SHA-1, or the size and modified time where the index has no hash
function cached(blogID, path, found) {
  return {
    blogID: blogID,
    path: path,
    version: found.sha1 || found.size + "-" + found.modified,
    size: found.size,
    sha1: found.sha1,
  };
}

// Opens the object for the content cache to download
function opener(blogID, path) {
  return function () {
    return fromS3(async function () {
      return (await s3.get(objectKey(blogID, path))).Body;
    });
  };
}

// The index record of a file small enough to read through the cache, or
// null for one to read straight from S3. Rejects if there is no such file.
async function smallFile(blogID, path, relPath) {
  const found = path === "/" ? null : await File.get(blogID, path);

  if (!found || found.type === "dir")
    throw new NotFoundError("Not a file: " + relPath);

  if (found.size <= config.folder_cache.max_file_bytes) return found;

  return null;
}

// Errors from the cache's own disk, which mean the cache can't hold the file
// right now, not that the file is unreadable
const CACHE_DISK_ERRORS = new Set([
  "ENOSPC",
  "EDQUOT",
  "EROFS",
  "EIO",
  "EACCES",
  "EPERM",
]);

// Runs fn with the cached copy of a small file. S3 holding bytes the index
// doesn't describe (ECHANGED: the index is behind a write), or the cache's
// disk failing (full, say), resolves to undefined, so the caller reads S3
// directly instead. An error from fn itself is passed on: by then a response
// may have started.
async function throughCache(blogID, path, found, fn) {
  let failedInside = false;

  try {
    return await contentCache().use(
      cached(blogID, path, found),
      opener(blogID, path),
      async function (local) {
        try {
          return await fn(local);
        } catch (err) {
          failedInside = true;
          throw err;
        }
      }
    );
  } catch (err) {
    if (
      !failedInside &&
      (err.code === "ECHANGED" || CACHE_DISK_ERRORS.has(err.code))
    )
      return undefined;
    throw err;
  }
}

let warnedWriteThrough = false;

// Puts the bytes a write has just uploaded into the content cache, under the
// version it has just recorded, from open() (a readable stream of the local
// copy: the Buffer, the spool file or writeFrom's source). Called after the
// index update and before the local copy goes. The cache checks the bytes
// against the record, so a source changed since its upload is refused, and
// the entry is keyed by this write's version: if another write has changed
// the file since, readers look for the newer version and never see this one.
//
// Never fails the write: the cache is only ever a copy, so any error (a full
// disk, ECHANGED) just leaves the next read to miss. Files over
// max_file_bytes are skipped, as the read paths stream those from S3; only
// ensureLocal would find them, and copying every big write would churn the
// cache for files most likely never asked for that way.
async function writeThrough(blogID, path, written, open) {
  if (written.size > config.folder_cache.max_file_bytes) return;

  try {
    await contentCache().put(cached(blogID, path, written), open);
  } catch (err) {
    if (err.code === "ECHANGED" || warnedWriteThrough) return;
    warnedWriteThrough = true;
    console.error(
      "storage/folder: could not fill the content cache after a write (logged once)",
      err
    );
  }
}

async function read(blogID, relPath) {
  const path = locate(blogID, relPath);
  const found = await smallFile(blogID, path, relPath);
  const data =
    found &&
    (await throughCache(blogID, path, found, (local) => fs.readFile(local)));

  if (data) return data;

  return fromS3(async function () {
    return slurp((await s3.get(objectKey(blogID, path))).Body);
  });
}

// The stream is returned at once and the object opened when it starts, so
// any failure is emitted as its "error" event, never thrown
function createReadStream(blogID, relPath, options) {
  const path = locate(blogID, relPath);
  const stream = new PassThrough();
  let source;
  let start = options && options.start;
  const end = options && options.end;
  let range;

  if (start !== undefined || end !== undefined) {
    start = start === undefined ? 0 : start;

    if (
      !Number.isInteger(start) ||
      start < 0 ||
      (end !== undefined && (!Number.isInteger(end) || end < start))
    ) {
      // fs.createReadStream throws this straight away; here it is the
      // stream's error, like every other failure
      const err = new RangeError(
        "storage/folder: invalid range " + start + "-" + end
      );
      err.code = "ERR_OUT_OF_RANGE";
      process.nextTick(function () {
        stream.destroy(err);
      });
      return stream;
    }

    range = "bytes=" + start + "-" + (end === undefined ? "" : end);
  }

  // A small file is read from its cached copy, held until the copy is open:
  // after that the open file outlives an eviction
  function fromCache(found) {
    return throughCache(blogID, path, found, function (local) {
      return new Promise(function (resolve, reject) {
        const file = fs.createReadStream(local, { start: start, end: end });

        file.on("open", function () {
          resolve(file);
        });
        file.on("error", reject);
      });
    });
  }

  smallFile(blogID, path, relPath)
    .then(async function (found) {
      const file = found && (await fromCache(found));

      if (file) return file;

      return (await s3.get(objectKey(blogID, path), { range: range })).Body;
    })
    .then(function (body) {
      if (stream.destroyed) return body.destroy();

      source = body;
      source.on("error", function (err) {
        stream.destroy(err);
      });
      source.pipe(stream);
    })
    .catch(function (err) {
      // A range starting past the end is empty on disk, an error on S3
      if (isRangeError(err)) return stream.end();
      if (s3.isNotFound(err)) err = new NotFoundError(err.message);
      stream.destroy(err);
    });

  stream.on("close", function () {
    if (source) source.destroy();
  });

  return stream;
}

async function serve(req, res, blogID, relPath, options) {
  options = options || {};

  let path = locate(blogID, relPath);

  // A trailing slash is the directory's index.html, as it is for sendFile
  if (!relPath || relPath.slice(-1) === "/")
    path = posix.join(path, "index.html");

  if (
    options.dotfiles === "ignore" &&
    path.split("/").some(function (segment) {
      return segment.charAt(0) === ".";
    })
  ) {
    throw new NotFoundError();
  }

  const found = await smallFile(blogID, path, relPath);
  const sent =
    found &&
    (await throughCache(blogID, path, found, (local) =>
      sendCached(res, local, found, options, objectKey(blogID, path))
    ));

  if (sent) return;

  return sendObject(req, res, objectKey(blogID, path), options, {
    notFound: function (err) {
      return new NotFoundError(err && err.message);
    },
    label: "[storage/folder] s3 stream failed blog=" + blogID + " path=" + path,
  });
}

// Sends a cached copy with res.sendFile, which handles Range and the
// conditional headers. The validators come from the index, not the copy's
// own times (the cache uses those for recency), so they are the same on every
// host and after every eviction. Resolves to true once sent.
function sendCached(res, local, found, options, key) {
  // The type an upload gives the object (extensionless paths are text/html),
  // so a cached copy is served as the S3 one would be. options.headers can
  // still override it.
  res.setHeader("Content-Type", contentTypeFor(key));
  res.setHeader(
    "ETag",
    found.sha1
      ? '"' + found.sha1 + '"'
      : 'W/"' + found.size + "-" + found.modified + '"'
  );
  res.setHeader("Last-Modified", new Date(found.modified).toUTCString());

  return new Promise(function (resolve, reject) {
    res.sendFile(
      local,
      {
        maxAge: options.maxAge || 0,
        immutable: !!options.immutable,
        dotfiles: "allow",
        headers: options.headers,
      },
      function (err) {
        if (!err) return resolve(true);
        if (err.status === 404 || err.code === "ENOENT")
          return reject(new NotFoundError(err.message));
        reject(err);
      }
    );
  });
}

async function write(blogID, relPath, data, options) {
  const flags = ((options && options.flags) || []).map(File.flags.normalize);

  // The stream can fail during the awaits below, before pipeline listens for
  // it, and an "error" with no listener would take down the process
  if (data instanceof Readable) data.on("error", noop);

  const path = locate(blogID, relPath);

  if (path === "/")
    throw new Error("storage/folder: write needs a path inside the folder");

  await checkWritable(blogID, path, "file");

  if (!(data instanceof Readable)) {
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const written = await record(
      blogID,
      path,
      await s3.putBuffer(objectKey(blogID, path), body),
      Date.now(),
      flags
    );

    return writeThrough(blogID, path, written, async () =>
      Readable.from([body])
    );
  }

  if (data.errored) throw data.errored;

  // An upload of unknown length needs multipart, which is more requests and
  // more to go wrong for the small files most writes are. Spooling to disk
  // first gives a length, and a stream which fails part way never reaches
  // S3, so the object already there is kept. The spool is copied into the
  // cache rather than renamed: it is at most max_file_bytes by then, and a
  // copy keeps the cache's one checked way in.
  const spool = join(config.tmp_directory, SPOOL_DIRECTORY, uuid());

  try {
    await fs.ensureDir(dirname(spool));
    await pipeline(data, fs.createWriteStream(spool));

    const uploaded = await s3.uploadFile(objectKey(blogID, path), spool);
    const recorded = await record(blogID, path, uploaded, Date.now(), flags);

    await writeThrough(blogID, path, recorded, async () =>
      fs.createReadStream(spool)
    );
  } finally {
    await fs.remove(spool).catch(noop);
  }
}

// A copy is modified now, as fs.copyFile makes it on disk. A move keeps the
// source's modified time, as a rename does. options.modified (ms) overrides
// both. The source
// is copied into the content cache before a move deletes it, rather than
// moved there: it is the caller's file, maybe on another disk, and copying
// leaves what happens to it exactly as before, whatever the cache does.
async function writeFrom(blogID, relPath, srcPath, options) {
  const move = !!(options && options.move);
  const given = options && options.modified;
  const path = locate(blogID, relPath);

  if (path === "/")
    throw new Error("storage/folder: write needs a path inside the folder");

  await checkWritable(blogID, path, "file");

  let modified;
  let uploaded;

  try {
    modified =
      given !== undefined
        ? given
        : move
          ? (await fs.stat(srcPath)).mtimeMs
          : Date.now();
    uploaded = await s3.uploadFile(objectKey(blogID, path), srcPath);
  } catch (err) {
    if (err.code === "ENOENT") throw new NotFoundError(err.message);
    throw err;
  }

  const written = await record(blogID, path, uploaded, modified);

  await writeThrough(blogID, path, written, async () =>
    fs.createReadStream(srcPath)
  );

  if (move) await fs.remove(srcPath);
}

// A staging place for a tool which writes to a path itself. commit uploads
// whatever is there, through writeFrom so it fills the cache, and deletes it.
async function path(blogID, relPath) {
  const p = locate(blogID, relPath);

  return join(
    config.tmp_directory,
    STAGING_DIRECTORY,
    blogID,
    ...p.split("/").filter(Boolean)
  );
}

// Uploads the file a tool wrote to path(blogID, relPath), or every file
// below it for a directory. Nothing there is not an error, as on disk.
async function commit(blogID, relPath) {
  const p = locate(blogID, relPath);
  const staged = await path(blogID, p);
  let stat;

  try {
    stat = await fs.stat(staged);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return;
    throw err;
  }

  const files = [];

  if (stat.isDirectory()) {
    for await (const file of walkLocal(staged)) files.push(posix.join(p, file));
  } else {
    files.push(p);
  }

  for (const target of files) {
    const local = await path(blogID, target);

    await writeFrom(blogID, target, local);
    await fs.remove(local).catch(noop);
  }
}

// The index record of the file at path, which must be a file
async function fileAt(blogID, path, relPath) {
  const found = await File.get(blogID, path);

  if (!found) throw new NotFoundError("No such file: " + relPath);
  if (found.type === "dir")
    throw failure("EISDIR", "Is a directory: " + relPath);

  return found;
}

// The path of a copy of the file in the content cache. The copy is
// read-only, and may be evicted once it is no longer recent, so use it
// straight away: open it, or hand it to a tool, rather than keeping the path.
// For a tool which runs for longer, see withLocal.
async function ensureLocal(blogID, relPath) {
  return (await ensureLocalWithStat(blogID, relPath)).localPath;
}

// ensureLocal, resolving to { localPath, size, modified }: the size and
// modified time (as stat gives them) come from the index record the copy was
// fetched for, so a caller which wants both reads the index once, and they
// describe the bytes at localPath even if a write lands in between.
async function ensureLocalWithStat(blogID, relPath) {
  const path = locate(blogID, relPath);

  // A second try picks up the index catching up with a write in progress
  for (let attempt = 0; ; attempt++) {
    const found = await fileAt(blogID, path, relPath);

    try {
      const localPath = await contentCache().get(
        cached(blogID, path, found),
        opener(blogID, path)
      );

      return { localPath, size: found.size, modified: found.modified };
    } catch (err) {
      if (err.code !== "ECHANGED" || attempt) throw err;
    }
  }
}

// Calls fn with the path of a copy of the file in the content cache, and
// resolves to what fn resolves to. The copy is pinned until fn has settled,
// in this process and in every other one sharing the cache directory (see
// ./cache.js), so a tool may take as long as it needs. The path is read-only
// and is not valid after fn returns. fn is also given { size, modified } from
// the index record the copy was fetched for, as stat gives them.
async function withLocal(blogID, relPath, fn) {
  const path = locate(blogID, relPath);

  for (let attempt = 0; ; attempt++) {
    const found = await fileAt(blogID, path, relPath);
    let failedInside = false;

    try {
      return await contentCache().use(
        cached(blogID, path, found),
        opener(blogID, path),
        async function (local) {
          try {
            return await fn(local, {
              size: found.size,
              modified: found.modified,
            });
          } catch (err) {
            failedInside = true;
            throw err;
          }
        }
      );
    } catch (err) {
      if (failedInside || err.code !== "ECHANGED" || attempt) throw err;
    }
  }
}

async function mkdir(blogID, relPath) {
  const path = locate(blogID, relPath);

  // The folder itself always exists
  if (path === "/") return;

  const found = await checkWritable(blogID, path, "dir");

  if (found) return;

  await writeMarker(blogID, path);
  await File.set(blogID, path, { type: "dir", modified: Date.now() });
}

// Deletes from S3 everything at and below path, whatever the index says, so
// nothing it missed is left behind, then forgets it in the index
// A directory's files are left to the weekly Perma-Cache sweep.
async function removePath(blogID, path, found) {
  if (found && found.type === "file")
    await s3.deleteKeys([objectKey(blogID, path)]);
  else await s3.remove(objectKey(blogID, path));

  await File.remove(blogID, path);

  if (found && found.type === "file") await purgeCdnCopy(blogID, path, found);
}

async function removeOne(blogID, relPath, onlyDirectory) {
  const path = locate(blogID, relPath);

  // Emptying the folder is not a remove: removeAll deletes the blog
  if (path === "/")
    throw new Error("storage/folder: remove needs a path inside the folder");

  const found = await File.get(blogID, path);

  if (onlyDirectory && found && found.type !== "dir") {
    throw failure("ENOTDIR", "Not a directory: " + relPath);
  }

  await removePath(blogID, path, found);
  await keepParent(blogID, path);
}

function rmdir(blogID, relPath) {
  return removeOne(blogID, relPath, true);
}

function remove(blogID, relPath) {
  return removeOne(blogID, relPath, false);
}

// The index records of everything below a directory, a batch at a time
async function* recordsBelow(blogID, dir) {
  let batch = [];

  async function flush() {
    const records = await Promise.all(
      batch.map(function (p) {
        return File.get(blogID, p);
      })
    );

    return batch.map(function (p, i) {
      return { path: p, record: records[i] };
    });
  }

  for await (const p of File.subtree(blogID, dir)) {
    batch.push(p);

    if (batch.length >= 500) {
      yield await flush();
      batch = [];
    }
  }

  if (batch.length) yield await flush();
}

// Copy, then delete: S3 cannot rename, and a directory is many objects. The
// destination's records keep the source's sizes, times and hashes, as a
// rename keeps them on disk.
async function move(blogID, from, to) {
  const source = locate(blogID, from);
  const destination = locate(blogID, to);

  if (source === "/" || destination === "/") {
    throw new Error("storage/folder: move needs paths inside the folder");
  }

  const found = await File.get(blogID, source);

  if (!found) throw new NotFoundError("No such file or directory: " + from);

  if (source === destination) return;

  if (destination.indexOf(source + "/") === 0) {
    throw failure("EINVAL", "Cannot move " + from + " into itself");
  }

  // Replacing the destination would delete the source along with it
  if (source.indexOf(destination + "/") === 0) {
    throw failure(
      "EINVAL",
      "Cannot move " + from + " over its own ancestor " + to
    );
  }

  // Whatever is at the destination is replaced, but not anything above it
  const replaced = await File.get(blogID, destination);

  await checkWritable(
    blogID,
    destination,
    replaced ? replaced.type : found.type
  );

  if (replaced) await removePath(blogID, destination, replaced);

  if (found.type === "file") {
    await s3.copy(objectKey(blogID, source), objectKey(blogID, destination), {
      contentType: contentTypeFor(objectKey(blogID, destination)),
    });
    await File.set(blogID, destination, found);
    await s3.deleteKeys([objectKey(blogID, source)]);
    await File.remove(blogID, source);
    await keepParent(blogID, source);
    await purgeCdnCopy(blogID, source, found);
    return;
  }

  const from_ = prefixOf(blogID, source);
  const to_ = prefixOf(blogID, destination);
  const pool = createPool(COPY_CONCURRENCY);
  let copied = 0;

  try {
    for await (const entry of s3.listEntries(from_)) {
      const target = to_ + entry.key.slice(from_.length);
      copied++;
      // A file's type follows its new name; a marker stays a marker
      await pool.add(
        s3.copy.bind(
          null,
          entry.key,
          target,
          target.slice(-1) === "/"
            ? {}
            : { contentType: contentTypeFor(target) }
        )
      );
    }

    await pool.drain();
  } catch (err) {
    await pool.drain().catch(noop);
    throw err;
  }

  // A directory only the index knew about, with no objects and no marker
  if (!copied) await writeMarker(blogID, destination);

  await File.set(blogID, destination, found);

  for await (const batch of recordsBelow(blogID, source)) {
    await Promise.all(
      batch.map(function (item) {
        if (item.record) return purgeCdnCopy(blogID, item.path, item.record);
      })
    );

    await File.setMany(
      blogID,
      batch
        .filter(function (item) {
          return item.record;
        })
        .map(function (item) {
          return Object.assign({}, item.record, {
            path: destination + item.path.slice(source.length),
          });
        })
    );
  }

  await s3.removePrefix(from_);
  await File.remove(blogID, source);
  await keepParent(blogID, source);
}

async function stat(blogID, relPath, options) {
  const path = locate(blogID, relPath);
  const found = await File.get(blogID, path);

  if (!found) throw new NotFoundError("No such file or directory: " + relPath);

  const isDirectory = found.type === "dir";
  const result = {
    isDirectory: isDirectory,
    size: isDirectory ? 0 : found.size,
    modified: found.modified,
  };

  // Only a flagged file has these keys (models/file/flags.js)
  if (found.flags) {
    result.flags = found.flags;
    if (File.flags.isPlaceholder(found)) result.placeholder = true;
  }

  // Dropbox's content_hash is not in the index (its SHA-1 is), so this costs
  // a read of the file. The Dropbox walk asks only for a file whose SHA-1 it
  // has no stored content_hash for (clients/util/remoteHashes.js)
  if (options && options.hash && !isDirectory) {
    result.hash = await hashFile(await ensureLocal(blogID, path));
  }

  // Free from the index, unless a rebuild without hashing left it out. Then
  // the file is read once to hash it, and the SHA-1 kept in the index, so a
  // client comparing hashes (clients/util/remoteHashes.js) doesn't read it on
  // every walk
  if (options && options.sha1 && !isDirectory) {
    result.sha1 = found.sha1;
    if (!result.sha1) {
      result.sha1 = await sha1File(await ensureLocal(blogID, path));
      try {
        await File.fillSha1(blogID, path, found, result.sha1);
      } catch (err) {
        console.error("storage: could not keep the SHA-1 of", relPath, err);
      }
    }
  }

  return result;
}

// An empty stand-in for a file Blot could not fetch, flagged with why
// (flag's code must be a placeholder code), so nothing mistakes it for a
// file which really is empty
async function writePlaceholder(blogID, relPath, flag) {
  const normalized = File.flags.normalize(flag);

  if (!File.flags.CODES[normalized.code].placeholder) {
    throw new Error(
      "storage/folder: " + normalized.code + " is not a placeholder code"
    );
  }

  return write(blogID, relPath, Buffer.alloc(0), { flags: [normalized] });
}

// Whether the file at path is a placeholder. Nothing there is not one.
async function isPlaceholder(blogID, relPath) {
  const found = await File.get(blogID, locate(blogID, relPath));
  return File.flags.isPlaceholder(found);
}

// Replaces one source's flags on a file, without touching its bytes. With
// { sha1 }, only while the file still has those bytes. Resolves to whether
// the file was there to flag.
async function setFlags(blogID, relPath, source, flags, options) {
  return File.setFlags(blogID, locate(blogID, relPath), source, flags, options);
}

// An async iterator of { path, size, modified, flags, placeholder } for
// every flagged file in the folder, for scripts and disconnects: it reads
// the whole index
async function* flagged(blogID) {
  for await (const found of File.flagged(blogID, "/")) {
    yield {
      path: found.path,
      size: found.size,
      modified: found.modified,
      flags: found.flags,
      placeholder: File.flags.isPlaceholder(found),
    };
  }
}

async function exists(blogID, relPath) {
  try {
    await stat(blogID, relPath);
    return true;
  } catch (err) {
    if (err instanceof NotFoundError) return false;
    throw err;
  }
}

// A directory's entries, in listing order, or NotFoundError
async function entriesOf(blogID, path, relDir) {
  const entries = await File.listAll(blogID, path);

  if (!entries) throw new NotFoundError("No such directory: " + relDir);

  return entries;
}

function toEntry(entry) {
  const isDirectory = entry.type === "dir";
  const result = {
    name: entry.name,
    isDirectory: isDirectory,
    size: isDirectory ? 0 : entry.size,
    modified: entry.modified,
  };

  // The SHA-1 the index holds, free: a client comparing the folder with its
  // remote (clients/util/remoteHashes.js) needs it for every file it lists
  if (!isDirectory && entry.sha1) result.sha1 = entry.sha1;

  // As stat: only a flagged file has these keys
  if (entry.flags) {
    result.flags = entry.flags;
    if (File.flags.isPlaceholder(entry)) result.placeholder = true;
  }

  return result;
}

// One page from the index, which keeps each directory's names in order, so
// a page costs the same however large the directory is
async function list(blogID, relDir, options) {
  options = options || {};

  const limit = options.limit === undefined ? DEFAULT_LIMIT : options.limit;

  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error("storage/folder: limit must be a positive integer");
  }

  const after = options.cursor ? decodeCursor(options.cursor) : null;
  const path = locate(blogID, relDir);
  const page = await File.list(blogID, path, { after: after, limit: limit });

  if (!page) throw new NotFoundError("No such directory: " + relDir);

  return {
    entries: page.entries.map(toEntry),
    cursor: page.next === null ? null : encodeCursor(page.next),
  };
}

// A page of a directory's visible entries by position, for pages a person
// picks by number (models/file's range)
async function listPage(blogID, relDir, options) {
  const path = locate(blogID, relDir);
  const page = await File.range(blogID, path, options);

  if (!page) throw new NotFoundError("No such directory: " + relDir);

  return { entries: page.entries.map(toEntry), total: page.total };
}

async function listNames(blogID, relDir) {
  const path = locate(blogID, relDir);

  return (await entriesOf(blogID, path, relDir)).map(function (entry) {
    return { name: entry.name, isDirectory: entry.type === "dir" };
  });
}

async function listAll(blogID, relDir) {
  const path = locate(blogID, relDir);

  return (await entriesOf(blogID, path, relDir)).map(toEntry);
}

// Depth first and in listing order, a page of a
// directory at a time, so a large directory is not held whole (except one
// without its sorted set, see models/file's README). A directory
// which vanishes mid-walk is skipped; the one asked for must exist.
async function* walk(blogID, relDir, options) {
  const path = locate(blogID, relDir);
  const directories = !!(options && options.directories);

  async function* visit(current, top) {
    const pages = File.pages(blogID, current);
    let page;

    while (true) {
      try {
        page = await pages.next();
      } catch (err) {
        if (err.code !== "ENOENT") throw err;
        if (top) throw new NotFoundError("No such directory: " + relDir);
        return;
      }

      if (page.done) return;

      for (const entry of page.value) {
        const full =
          current === "/" ? "/" + entry.name : current + "/" + entry.name;

        if (entry.type === "dir") {
          if (directories) yield full;
          yield* visit(full, false);
        } else {
          yield full;
        }
      }
    }
  }

  yield* visit(path, true);
}

async function resolveCaseInsensitive(blogID, relPath) {
  const path = locate(blogID, relPath);
  const found = await File.resolveCaseInsensitive(blogID, path);

  if (found === null) throw new NotFoundError("No path matches: " + relPath);

  return found;
}

// Deletes the blog's whole folder from S3, then its index, its cached
// copies and anything it left in the tmp directory
async function removeAll(blogID) {
  checkBlogID(blogID);

  await s3.removePrefix(root(blogID));
  await File.removeAll(blogID);
  await contentCache().removeBlog(blogID).catch(noop);
  await fs
    .remove(join(config.tmp_directory, STAGING_DIRECTORY, blogID))
    .catch(noop);
}

async function sha1Of(key) {
  const hash = crypto.createHash("sha1");
  const data = await s3.get(key);

  for await (const chunk of data.Body) hash.update(chunk);

  return hash.digest("hex");
}

// Index records for everything in a blog's folder in S3, from a full
// listing, for rebuilding models/file. A file's modified time is when its
// object was written, so a time a move kept is lost. With { hash: true }
// every file is downloaded to compute its SHA-1; without it, the records
// have none.
async function* indexRecords(blogID, options) {
  checkBlogID(blogID);

  const prefix = root(blogID);
  const hash = !!(options && options.hash);

  for await (const entry of s3.listEntries(prefix)) {
    const rel = entry.key.slice(prefix.length);
    const modified = entry.modified ? new Date(entry.modified).getTime() : 0;

    // The folder's own marker, if anything made one
    if (!rel || rel === "/") continue;

    if (rel.slice(-1) === "/") {
      yield {
        path: "/" + rel.slice(0, -1),
        type: "dir",
        size: 0,
        modified: modified,
      };
    } else {
      yield {
        path: "/" + rel,
        type: "file",
        size: entry.size,
        modified: modified,
        sha1: hash ? await sha1Of(entry.key) : "",
      };
    }
  }
}

// Replaces a blog's models/file index with one built from S3
function rebuildIndex(blogID, options) {
  return File.rebuild(blogID, indexRecords(blogID, options));
}

module.exports = {
  root,
  read,
  createReadStream,
  serve,
  write,
  writePlaceholder,
  isPlaceholder,
  setFlags,
  flagged,
  writeFrom,
  path,
  commit,
  ensureLocal,
  ensureLocalWithStat,
  withLocal,
  mkdir,
  rmdir,
  remove,
  move,
  stat,
  exists,
  list,
  listPage,
  listNames,
  listAll,
  walk,
  resolveCaseInsensitive,
  removeAll,
  indexRecords,
  rebuildIndex,
};
