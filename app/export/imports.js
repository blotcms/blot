const crypto = require("crypto");
const fs = require("fs-extra");
const client = require("../models/client");
const s3 = require("../storage/s3");

// An export someone has given Blot to restore: a zip they uploaded, which is
// kept in the bucket under imports/<uid>/, or one of the exports of their own
// sites (exports/<blogID>/). It belongs to the account, not a site, so a site
// other than the one it was uploaded on can be restored from it.
//
// The browser uploads the zip a piece of PART_SIZE at a time, each in a
// request of its own (the dashboard parses at most 30 MB per request), and
// each piece becomes a part of one multipart upload in the bucket.
//
// user:<uid>:import:<id> is a hash: id, key (the zip in the bucket), name,
// size, parts (how many pieces), uploadId, state (uploading | ready), from
// (upload | export), createdAt, summary (JSON, once read). Each piece's ETag is
// in user:<uid>:import:<id>:parts. Both expire KEEP_MS after the upload began,
// and the daily sweep deletes older zips.

const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const PART_SIZE = 16 * 1024 * 1024;
const MAX_SIZE = 100 * 1024 * 1024 * 1024;

// A zip uploaded for an importer (dashboard/site/import/upload_router.js) is
// held, with its import's output and the ZIP made from it, on the unit's
// temporary disk, so each is capped well below a restore's, as are how many
// one import takes
const IMPORTER_MAX_SIZE = 5 * 1024 * 1024 * 1024;
const IMPORTER_MAX_FILES = 20;

class ImportError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status || 400;
  }
}

const key = {
  record: (uid, id) => "user:" + uid + ":import:" + id,
  parts: (uid, id) => "user:" + uid + ":import:" + id + ":parts",
};

function validID(id) {
  return typeof id === "string" && /^[a-f0-9]{32}$/.test(id);
}

function objectKey(uid, id) {
  return "imports/" + uid + "/" + id + ".zip";
}

function parse(hash) {
  if (!hash || !hash.id) return null;

  const record = Object.assign({}, hash);

  record.size = Number(record.size);
  record.parts = Number(record.parts);
  record.createdAt = Number(record.createdAt);
  record.summary = record.summary ? JSON.parse(record.summary) : null;

  return record;
}

async function get(uid, id) {
  if (!validID(id)) return null;
  return parse(await client.hGetAll(key.record(uid, id)));
}

async function save(uid, record) {
  const recordKey = key.record(uid, record.id);
  const multi = client.multi();

  multi.hSet(recordKey, record);
  multi.pExpire(recordKey, KEEP_MS);
  await multi.exec();
}

function gigabytes(bytes) {
  return Math.round(bytes / (1024 * 1024 * 1024)) + " GB";
}

// Starts an upload of a zip of size bytes, of at most maxSize. Resolves to
// { id, partSize, parts }.
async function begin(uid, { name, size }, { maxSize = MAX_SIZE } = {}) {
  size = Number(size);

  if (!Number.isInteger(size) || size < 1)
    throw new ImportError("Please choose a file to upload");

  if (size > maxSize)
    throw new ImportError(
      maxSize < MAX_SIZE
        ? "This file is too large: the most is " + gigabytes(maxSize)
        : "This file is too large"
    );

  const id = crypto.randomBytes(16).toString("hex");
  const objectName = objectKey(uid, id);
  const uploadId = await s3.createMultipart(objectName, {
    contentType: "application/zip",
  });
  const parts = Math.ceil(size / PART_SIZE);

  await save(uid, {
    id,
    key: objectName,
    name: String(name || "export.zip").slice(0, 200),
    size: String(size),
    parts: String(parts),
    uploadId,
    state: "uploading",
    from: "upload",
    createdAt: String(Date.now()),
  });

  return { id, partSize: PART_SIZE, parts };
}

// The size piece n (from 1) of an upload must have
function pieceSize(record, n) {
  return n < record.parts
    ? PART_SIZE
    : record.size - (record.parts - 1) * PART_SIZE;
}

// Adds piece n, from a local file which stays the caller's
async function part(uid, id, n, localPath) {
  const record = await get(uid, id);

  n = Number(n);

  if (!record || record.state !== "uploading")
    throw new ImportError("This upload has finished or expired", 404);

  if (!Number.isInteger(n) || n < 1 || n > record.parts)
    throw new ImportError("This part doesn't belong to the upload");

  const body = await fs.readFile(localPath);

  if (body.length !== pieceSize(record, n))
    throw new ImportError("This part is the wrong size");

  const etag = await s3.uploadPart(record.key, record.uploadId, n, body);

  await client.hSet(key.parts(uid, id), String(n), etag);
  await client.pExpire(key.parts(uid, id), KEEP_MS);
}

// Joins the pieces into the zip. Resolves to the record.
async function complete(uid, id) {
  const record = await get(uid, id);

  if (!record) throw new ImportError("This upload has expired", 404);
  if (record.state === "ready") return record;

  const etags = await client.hGetAll(key.parts(uid, id));
  const parts = [];

  for (let n = 1; n <= record.parts; n++) {
    if (!etags[n]) throw new ImportError("Part of the file is missing");
    parts.push({ PartNumber: n, ETag: etags[n] });
  }

  await s3.completeMultipart(record.key, record.uploadId, parts);
  await client.hSet(key.record(uid, id), "state", "ready");
  await client.del(key.parts(uid, id));

  return get(uid, id);
}

// Deletes an upload of the person's: its zip in the bucket, whatever of the
// upload is unfinished, and its records. Used once an importer has read it.
// An export of one of their sites is never deleted, since it isn't theirs to
// remove. Resolves quietly for an upload that is already gone.
async function remove(uid, id) {
  const record = await get(uid, id);

  if (!record || record.from !== "upload") return;

  if (record.state === "uploading" && record.uploadId)
    await s3.abortMultipart(record.key, record.uploadId).catch(() => {});

  await s3.deleteKeys([record.key]);
  await client.del([key.record(uid, id), key.parts(uid, id)]);
}

// An import of an export of one of the person's own sites, which is read
// where it is, with no copy
async function fromExport(uid, blogID, exportRecord) {
  const id = crypto.randomBytes(16).toString("hex");
  const exportKey = require("./job").objectKey(blogID, exportRecord.id);
  const info = await s3.head(exportKey);

  if (!info) throw new ImportError("This export has expired", 404);

  await save(uid, {
    id,
    key: exportKey,
    name: "export.zip",
    size: String(info.size),
    parts: "0",
    uploadId: "",
    state: "ready",
    from: "export",
    createdAt: String(Date.now()),
  });

  return get(uid, id);
}

// What the export holds, read once and kept with the record: { format,
// title, handle, client, counts, lost }. Rejects with an ArchiveError for an
// archive which isn't an export.
async function summarize(uid, id) {
  const record = await get(uid, id);

  if (!record || record.state !== "ready")
    throw new ImportError("This upload has expired", 404);

  if (record.summary) return record.summary;

  const { Archive } = require("./restore/archive");
  const source = require("./restore/source");
  const archive = await Archive.open({ key: record.key });

  try {
    const data = await source.read(archive);
    const summary = {
      format: data.format,
      title: typeof data.settings.title === "string" ? data.settings.title : "",
      handle:
        typeof data.settings.handle === "string" ? data.settings.handle : "",
      client:
        typeof data.settings.client === "string" ? data.settings.client : "",
      timeZone:
        typeof data.settings.timeZone === "string"
          ? data.settings.timeZone
          : "",
      counts: {
        entries: Object.keys(data.entries).length,
        files: data.folder.filter((item) => !item.isDirectory).length,
        templates: data.templates.length,
        redirects: data.redirects.length,
      },
      lost: data.lost,
    };

    await client.hSet(key.record(uid, id), "summary", JSON.stringify(summary));
    return summary;
  } finally {
    archive.close();
  }
}

// Deletes uploads older than KEEP_MS. Resolves to how many.
async function sweep({ now = Date.now() } = {}) {
  const stale = [];

  for await (const entry of s3.listEntries("imports/")) {
    if (!entry.key) continue;

    const modified = entry.modified ? new Date(entry.modified).getTime() : 0;

    if (!modified || now - modified >= KEEP_MS) stale.push(entry.key);
  }

  for (let i = 0; i < stale.length; i += 1000)
    await s3.deleteKeys(stale.slice(i, i + 1000));

  return stale.length;
}

module.exports = {
  KEEP_MS,
  PART_SIZE,
  MAX_SIZE,
  IMPORTER_MAX_SIZE,
  IMPORTER_MAX_FILES,
  ImportError,
  begin,
  complete,
  fromExport,
  get,
  objectKey,
  part,
  remove,
  summarize,
  sweep,
  validID,
};
