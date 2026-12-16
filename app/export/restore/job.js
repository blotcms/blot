const client = require("../../models/client");
const clfdate = require("../../helper/clfdate");
const alarm = require("../../helper/alarm");
const { restore, RestoreError } = require("./index");

// A restore runs in the background, like an export (app/export/job.js), in
// whichever process that runs jobs claims its alarm. A process killed
// mid-restore lets the alarm's lease lapse, and the restore carries on
// elsewhere from the step it had reached (state).
//
// blog:<id>:restore is a hash: importID, key (the zip in the bucket), uid,
// state (queued | running | done | failed), step, files, report (JSON),
// queuedAt, finishedAt, attempts, error. A blog has at most one restore.

const MAX_ATTEMPTS = 5;
const ALARM_NAME = "site-restores";

const key = (blogID) => "blog:" + blogID + ":restore";

function parse(hash) {
  if (!hash || !hash.importID) return null;

  const record = Object.assign({}, hash);

  record.attempts = Number(record.attempts || 0);
  record.files = Number(record.files || 0);
  record.queuedAt = Number(record.queuedAt || 0);
  record.finishedAt = Number(record.finishedAt || 0);
  record.report = record.report ? JSON.parse(record.report) : null;

  return record;
}

async function get(blogID) {
  return parse(await client.hGetAll(key(blogID)));
}

function inProgress(record) {
  return !!record && (record.state === "queued" || record.state === "running");
}

// Queues the restore of an import into the blog. Resolves to the record. A
// restore already queued or running is returned instead; one which finished
// is replaced.
async function start(blogID, { importID, objectKey, uid }) {
  const current = await get(blogID);

  if (inProgress(current)) return current;

  const multi = client.multi();

  multi.del(key(blogID));
  multi.hSet(key(blogID), {
    importID,
    key: objectKey,
    uid: uid || "",
    state: "queued",
    step: "",
    files: "0",
    attempts: "0",
    queuedAt: String(Date.now()),
  });
  // In the same transaction, so there is never a queued restore with nothing
  // to run it
  alarms.queueSet(multi, blogID, Date.now());
  await multi.exec();

  return get(blogID);
}

async function fail(blogID, message) {
  await client.hSet(key(blogID), {
    state: "failed",
    finishedAt: String(Date.now()),
    error: message,
  });
}

// Errors no attempt would get past
function permanent(err) {
  return (
    err instanceof RestoreError ||
    (err && (err.code === "EARCHIVE" || err.code === "ENOBLOG"))
  );
}

// The alarm's handler: at least once, so a restore which finished is left
// alone, and one which was running carries on from its step
async function run(blogID) {
  const record = await get(blogID);

  if (!inProgress(record)) return;

  if (record.attempts >= MAX_ATTEMPTS)
    return fail(blogID, "The restore was stopped too many times");

  await client.hSet(key(blogID), {
    state: "running",
    attempts: String(record.attempts + 1),
  });

  const state = {
    step: record.step || undefined,
    files: record.files,
    report: record.report || undefined,
  };

  async function save(next) {
    await client.hSet(key(blogID), {
      step: next.step || "",
      files: String(next.files || 0),
      report: JSON.stringify(next.report || null),
    });
  }

  let report;

  try {
    report = await restore(blogID, { key: record.key }, { state, save });
  } catch (err) {
    console.error(clfdate(), "Restore", blogID, "failed:", err);

    if (permanent(err)) return fail(blogID, err.message);

    if (record.attempts + 1 >= MAX_ATTEMPTS)
      return fail(blogID, "The restore could not be finished");

    await client.hSet(key(blogID), "error", String(err.message));
    throw err;
  }

  await client.hSet(key(blogID), {
    state: "done",
    finishedAt: String(Date.now()),
    report: JSON.stringify(report),
    error: "",
  });
}

// A long lease: one batch of the folder is a sync of up to 100 files
const alarms = alarm(ALARM_NAME, run, { leaseMs: 10 * 60 * 1000 });

module.exports = {
  MAX_ATTEMPTS,
  alarm: alarms,
  get,
  inProgress,
  key,
  run,
  start,
};
