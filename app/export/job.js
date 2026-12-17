const crypto = require("crypto");
const { ZipArchive } = require("archiver");
const config = require("../config");
const client = require("../models/client");
const Blog = require("../models/blog");
const File = require("../models/file");
const s3 = require("../storage/s3");
const email = require("../helper/email");
const clfdate = require("../helper/clfdate");
const alarm = require("../helper/alarm");
const blogExport = require("./index");

// An export is built in the background, by whichever process that runs jobs
// claims its alarm, and stored in the bucket under exports/, which is
// private: it is downloaded only through the dashboard. A process killed
// mid-export lets its lease lapse, and the export starts again elsewhere.
//
// Each export has a hash, blog:<id>:export:<exportID>, with:
//   id, state (queued | running | done | failed), queuedAt, startedAt,
//   finishedAt, attempts, phase, files, size, error, uid (who asked),
//   notify ("true" to email them when it is done)
// and is listed in blog:<id>:exports, scored by queuedAt. Both expire with
// the export, KEEP_MS after it was queued; the daily sweep deletes the zips.

const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

const MAX_ATTEMPTS = 3;

// How often a running export writes its progress
const PROGRESS_MS = 2000;

// An export of more than this is offered an email when it is done: each file
// is a request to the bucket, so a few hundred take more than a few seconds
const SLOW_FILES = 200;
const SLOW_BYTES = 100 * 1024 * 1024;

const ALARM_NAME = "site-exports";

const key = {
  record: (blogID, exportID) => "blog:" + blogID + ":export:" + exportID,
  list: (blogID) => "blog:" + blogID + ":exports",
};

// Exports are kept outside blog_*, so the bucket's public read of blog_*
// doesn't reach them
function objectKey(blogID, exportID) {
  return "exports/" + blogID + "/" + exportID + ".zip";
}

function validID(exportID) {
  return typeof exportID === "string" && /^[a-f0-9]{32}$/.test(exportID);
}

const NUMBERS = [
  "queuedAt",
  "startedAt",
  "finishedAt",
  "attempts",
  "files",
  "size",
];

function parse(hash) {
  if (!hash || !hash.id) return null;

  const record = Object.assign({}, hash);

  for (const name of NUMBERS)
    if (record[name] !== undefined) record[name] = Number(record[name]);

  record.notify = record.notify === "true";

  return record;
}

async function get(blogID, exportID) {
  if (!validID(exportID)) return null;
  return parse(await client.hGetAll(key.record(blogID, exportID)));
}

async function update(blogID, exportID, changes) {
  await client.hSet(key.record(blogID, exportID), changes);
}

// The blog's exports which haven't expired, newest first
async function list(blogID) {
  const ids = await client.zRangeByScore(
    key.list(blogID),
    Date.now() - KEEP_MS,
    "+inf"
  );
  const records = await Promise.all(ids.map((id) => get(blogID, id)));

  await client.zRemRangeByScore(key.list(blogID), "-inf", Date.now() - KEEP_MS);

  return records.filter(Boolean).reverse();
}

function inProgress(record) {
  return record.state === "queued" || record.state === "running";
}

// { files, bytes, slow }: whether an export of the blog will take more than a
// few seconds, from the totals of its folder
async function estimate(blogID) {
  const { files, bytes } = await File.totals(blogID);
  return { files, bytes, slow: files > SLOW_FILES || bytes > SLOW_BYTES };
}

// Queues an export of the blog and resolves to its record. An export already
// queued or running is returned instead of a second one (asking for an email
// now adds it to that one). options: { uid, notify }.
async function start(blogID, options = {}) {
  const current = (await list(blogID)).find(inProgress);

  if (current) {
    if (options.notify && !current.notify) {
      await update(blogID, current.id, {
        notify: "true",
        uid: options.uid || current.uid || "",
      });
      current.notify = true;
    }

    return current;
  }

  const exportID = crypto.randomBytes(16).toString("hex");
  const now = Date.now();
  const recordKey = key.record(blogID, exportID);
  const record = {
    id: exportID,
    state: "queued",
    queuedAt: String(now),
    attempts: "0",
    uid: options.uid || "",
    notify: options.notify ? "true" : "false",
  };

  const multi = client.multi();
  multi.hSet(recordKey, record);
  multi.pExpire(recordKey, KEEP_MS);
  multi.zAdd(key.list(blogID), { score: now, value: exportID });
  multi.pExpire(key.list(blogID), KEEP_MS);
  // In the same transaction, so there is never a queued export with nothing
  // to run it
  alarms.queueSet(multi, blogID + ":" + exportID, now);
  await multi.exec();

  return get(blogID, exportID);
}

// Builds the export into the bucket. Resolves to the finished record.
async function build(blogID, exportID) {
  const archive = new ZipArchive({ zlib: { level: 6 } });
  const objectName = objectKey(blogID, exportID);
  let progress = { phase: "settings", files: 0 };
  let written = progress;

  // Progress is written every PROGRESS_MS, not on every file
  const timer = setInterval(function () {
    if (written === progress) return;
    written = progress;
    update(blogID, exportID, {
      phase: progress.phase,
      files: String(progress.files),
    }).catch(function () {});
  }, PROGRESS_MS);

  const uploaded = s3.uploadStream(objectName, archive, {
    contentType: "application/zip",
  });

  // The upload rejecting stops the archive being read, so the writer would
  // wait for it forever: abort the writer too
  const controller = new AbortController();
  uploaded.catch(() => controller.abort());

  try {
    await blogExport.write(blogID, archive, {
      signal: controller.signal,
      onProgress: (value) => (progress = value),
    });
    await archive.finalize();
    const { size } = await uploaded;
    return size;
  } catch (err) {
    archive.abort();
    await uploaded.catch(() => {});
    throw err;
  } finally {
    clearInterval(timer);
  }
}

async function notify(blogID, record) {
  if (!record.notify || !record.uid) return;

  const blog = await Blog.get({ id: blogID });

  if (!blog) return;

  // Not waited for: a failed send is logged by helper/email
  email.EXPORT_READY(record.uid, {
    title: blog.title,
    url: config.protocol + config.host + "/sites/" + blog.handle + "/export",
  });
}

// The alarm's handler. At least once: an export already done or failed is
// left alone, and one that was running when its process died starts again.
async function run(id) {
  const [blogID, exportID] = id.split(":");
  const record = await get(blogID, exportID);

  if (!record || !inProgress(record)) return;

  if (record.attempts >= MAX_ATTEMPTS) {
    await update(blogID, exportID, {
      state: "failed",
      finishedAt: String(Date.now()),
      error: record.error || "The export was stopped too many times",
    });
    return;
  }

  await update(blogID, exportID, {
    state: "running",
    startedAt: String(Date.now()),
    attempts: String(record.attempts + 1),
    phase: "settings",
    files: "0",
  });

  let size;

  try {
    size = await build(blogID, exportID);
  } catch (err) {
    console.error(clfdate(), "Export", blogID, exportID, "failed:", err);

    const failed = err && err.message === "No blog";

    // A blog removed meanwhile, or the last attempt, fails for good;
    // otherwise the alarm tries again when its lease runs out
    if (failed || record.attempts + 1 >= MAX_ATTEMPTS) {
      await update(blogID, exportID, {
        state: "failed",
        finishedAt: String(Date.now()),
        error: "The export could not be finished",
      });
      return;
    }

    await update(blogID, exportID, { error: String(err && err.message) });
    throw err;
  }

  await update(blogID, exportID, {
    state: "done",
    finishedAt: String(Date.now()),
    size: String(size),
  });

  await notify(blogID, record);
}

// A stream of the export's zip, for the dashboard to send. Resolves to
// { body, size } or null if there is no such finished export.
async function open(blogID, exportID) {
  const record = await get(blogID, exportID);

  if (!record || record.state !== "done") return null;

  try {
    const data = await s3.get(objectKey(blogID, exportID));
    return { body: data.Body, size: data.ContentLength, record };
  } catch (err) {
    if (s3.isNotFound(err)) return null;
    throw err;
  }
}

// Deletes the zips of exports older than KEEP_MS, and of any blog which no
// longer exists. Resolves to how many were deleted.
async function sweep({ now = Date.now() } = {}) {
  const stale = [];
  let deleted = 0;

  for await (const entry of s3.listEntries("exports/")) {
    if (!entry.key) continue;

    const modified = entry.modified ? new Date(entry.modified).getTime() : 0;

    if (modified && now - modified < KEEP_MS) continue;

    stale.push(entry.key);

    if (stale.length === 1000) {
      await s3.deleteKeys(stale.splice(0));
      deleted += 1000;
    }
  }

  if (stale.length) {
    deleted += stale.length;
    await s3.deleteKeys(stale);
  }

  return deleted;
}

// Every export of a blog, for its removal
async function removeAll(blogID) {
  await s3.removePrefix("exports/" + blogID + "/");
}

// A lease longer than any pause between two files, renewed while it runs
const alarms = alarm(ALARM_NAME, run, { leaseMs: 5 * 60 * 1000 });

module.exports = {
  KEEP_MS,
  MAX_ATTEMPTS,
  alarm: alarms,
  estimate,
  get,
  key,
  list,
  objectKey,
  open,
  removeAll,
  run,
  start,
  sweep,
  validID,
};
