const fs = require("fs-extra");
const crypto = require("crypto");
const folder = require("../storage/folder");
const hashFileAsync = require("./transformer/hash");

// Below this, read the whole file into memory and hash it synchronously
// instead of going through helper/transformer/hash's readable-stream
// pipeline. Most callers point at small images/fonts, and a stream's
// setup/event overhead measurably dominates the hash itself at this size -
// a single buffered read+digest is faster in practice.
const SMALL_FILE_HASH_SIZE = 256 * 1024;

// Above this, skip content hashing and fall back to a token derived from
// size+mtime, so a build doesn't have to read a huge video/audio file just
// to version its URL.
// This still leans on a settable local mtime, but only as a cheap nudge for
// large files: a local mtime always changes when a file's content does, so
// it's a safe enough fingerprint here (unlike ctime, which this module
// never reads). Once blog folders live on S3, this branch is replaced by
// the object's own ETag, which S3 provides for free.
const MAX_CONTENT_HASH_SIZE = 5 * 1024 * 1024;

// Returns an 8-character hex digest identifying a file's contents, given
// its path and an already-fetched fs.Stats. Used to build CDN version
// tokens that only change when a file's content changes.
module.exports = function contentVersion(filePath, stat) {
  return version(
    stat,
    () => fs.readFile(filePath),
    () => hashFileAsync(filePath)
  );
};

// The same token for a file in a blog's folder, given its storage/folder
// stat: the file is only read when it is under the size cap, and only
// materialised locally when it is too big to read whole.
module.exports.fromFolder = function fromFolder(blogID, path, stat) {
  return version(
    { size: stat.size, mtimeMs: stat.modified },
    () => folder.read(blogID, path),
    async () => hashFileAsync(await folder.ensureLocal(blogID, path))
  );
};

// read resolves to the file's bytes, hash to its SHA-1 as hex
async function version(stat, read, hash) {
  if (stat.size > MAX_CONTENT_HASH_SIZE) {
    return statToken(stat);
  }

  try {
    if (stat.size <= SMALL_FILE_HASH_SIZE) {
      const buffer = await read();
      return crypto.createHash("sha1").update(buffer).digest("hex").slice(0, 8);
    }

    const digest = await hash();
    return digest.slice(0, 8);
  } catch (err) {
    // The file existed a moment ago (the caller already stat'd it) but
    // became unreadable before we could hash it - a rare local race, not
    // worth failing the whole build/render over.
    return statToken(stat);
  }
}

// Cheap size+mtime token, for callers that can't afford to read the file
// (the large-file redirect in blog/routes/assets.js runs during a request).
module.exports.fromStat = statToken;

// The same token from a storage/folder stat, which says `modified` where
// fs.Stats says mtimeMs: the same number, so the same token for the same file.
module.exports.fromFolderStat = (stat) =>
  statToken({ size: stat.size, mtimeMs: stat.modified });

// The token a folder file's URL was built with, from its storage/folder
// index record ({ size, modified, sha1 }), without reading the file: the
// index's sha1 is the SHA-1 of the content, which is what fromFolder hashes.
// null when the record has no sha1 (an index rebuilt without hashing) and
// the file is small enough that the token is a content hash.
module.exports.fromFolderRecord = function fromFolderRecord(record) {
  if (!record || typeof record.size !== "number") return null;

  if (record.size > MAX_CONTENT_HASH_SIZE)
    return statToken({ size: record.size, mtimeMs: record.modified });

  return typeof record.sha1 === "string" && record.sha1.length >= 8
    ? record.sha1.slice(0, 8)
    : null;
};

function statToken(stat) {
  return crypto
    .createHash("sha1")
    .update(`${stat.size}:${stat.mtimeMs}`)
    .digest("hex")
    .slice(0, 8);
}
