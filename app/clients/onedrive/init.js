const crypto = require("crypto");
const Blog = require("../../models/blog");
const clfdate = require("../../helper/clfdate");
const drain = require("../../helper/drain");
const email = require("../../helper/email");
const scheduleExclusive = require("../util/scheduleExclusive");
const onceAtStartup = require("../util/onceAtStartup");
const syncReport = require("../util/syncReport");
const Fix = require("../../sync/fix");
const establishSyncLock = require("../../sync/establishSyncLock");
const folderLock = require("../../sync/lock");
const config = require("../../config");
const database = require("./database");
const subscriptions = require("./subscriptions");
const startPolling = require("./poll");
const getHealth = require("./getHealth");
const { issueFromAccount } = require("./util/classifyError");

const FIFTEEN_MINUTES_IN_MS = 15 * 60 * 1000;
const LOCKED = "Failed to acquire folder lock";

// Whether err is how a sync stops when a disconnect aborts its lock's signal
const cancelled = (err, signal) =>
  (signal && signal.aborted) ||
  (!!err && (err.code === "ECANCELED" || err.name === "AbortError"));

const log = (...args) => console.log(clfdate(), "OneDrive:", ...args);

// Syncs from the stored delta link, taking the folder lock itself. Rejects
// with "Failed to acquire folder lock" while another sync holds it.
const deltaSync = (blogID) => require("./sync")(blogID);

// A transfer stopped part way (a deploy, a crash) leaves transfer_pending set
// and every sync skips the site until it finishes. Resuming uploads what
// OneDrive lacks, then enumerates OneDrive, so nothing the person added
// meanwhile is lost. Not while the account has an error that needs the person
// (signed out, folder deleted, OneDrive full).
const canResumeTransfer = (account) =>
  !!account && account.transfer_pending === true && !issueFromAccount(account);

// Resumes one site's first transfer under its folder lock. Resolves true if
// it finished, false if it was left alone (something holds the lock, it is no
// longer pending, or a disconnect stopped it). Rejects if it fails, which
// leaves transfer_pending set for the next sweep.
const resumeTransfer = async (blogID) => {
  if ((await folderLock.inspect(blogID)).held) return false;

  let lock;
  try {
    lock = await establishSyncLock(blogID);
  } catch (err) {
    if (err.message === LOCKED) return false;
    throw err;
  }

  const { folder, done } = lock;
  let error = null;

  try {
    // The setup this replaces may have finished just before we took the lock
    if (!canResumeTransfer(await database.get(blogID))) return false;

    log("Resuming initial transfer", blogID);
    folder.status("Syncing your folder to OneDrive");
    await folder.run(() =>
      require("./sync/reset-from-blot")(blogID, folder, {
        signal: folder.signal,
      })
    );
    return true;
  } catch (err) {
    if (cancelled(err, folder.signal)) return false;
    error = err;
    throw err;
  } finally {
    await done(error).catch((err) => {
      if (err !== error)
        console.error(clfdate(), "OneDrive: Error releasing lock", blogID, err);
    });
  }
};

// Sites whose transfer this process is resuming, so a sweep doesn't queue one
// again while an earlier resume of it is still running
const resuming = new Set();

// Resumes each site's transfer in turn, then syncs it. Never rejects.
const resumeTransfers = async (blogIDs) => {
  for (const blogID of blogIDs) {
    if (resuming.has(blogID)) continue;
    resuming.add(blogID);

    try {
      if (!(await resumeTransfer(blogID))) continue;
      log("Resumed initial transfer", blogID);
      await deltaSync(blogID).catch((err) => {
        if (err.message !== LOCKED) throw err;
      });
      await subscriptions.ensure(blogID);
    } catch (err) {
      if (err && err.message === LOCKED) continue;
      if (cancelled(err)) continue;
      console.error(
        clfdate(),
        "OneDrive: Error resuming initial transfer",
        blogID,
        err
      );
    } finally {
      resuming.delete(blogID);
    }
  }
};

// Runs the full resync (sync/reset-to-blot) under the site's folder lock, so
// it can't race a notification's sync. A disconnect stops it part way: it
// rejects with an error `cancelled` recognises. Resolves to the walk's
// summary, or null when the transfer turned out to be incomplete.
const resetToBlotWithLock = async (blogID, publish) => {
  const { folder, done } = await establishSyncLock(blogID);
  let error = null;

  try {
    return await folder.run(() =>
      require("./sync/reset-to-blot")(
        blogID,
        publish,
        folder.update,
        folder.signal
      )
    );
  } catch (err) {
    if (err && err.code === "ONEDRIVE_TRANSFER_INCOMPLETE") {
      publish(err.message);
      return null;
    }
    error = err;
    throw err;
  } finally {
    await done(error).catch((err) => {
      if (err !== error)
        console.error(clfdate(), "OneDrive: Error releasing lock", blogID, err);
    });
  }
};

// Never rejects: resolves with Fix's error and report, so the caller decides
// what to report. Fix() can fail part way and still return the repairs it
// made before that (err.report).
const fixBlog = async (blog) => {
  try {
    return { error: null, report: await Fix(blog) };
  } catch (error) {
    console.error(clfdate(), "OneDrive: Fix error for blog", blog.id, error);
    return { error, report: error.report };
  }
};

// The hour of the day (UTC) when a site gets its full resync, spread over the
// day by the site's ID so they don't all run at once
const fullResyncHour = (blogID) =>
  crypto.createHash("sha256").update(String(blogID)).digest().readUInt32BE(0) %
  24;

// Notifications from Graph can arrive hours late or never, so every hour each
// OneDrive site gets a delta sync (it asks OneDrive for what changed since the
// last one, one cheap request when nothing has). Re-reading the whole folder
// and running Fix() is much dearer, and only guards against a change the delta
// itself missed, so that happens once a day per site.
const validateAllBlogs = async ({ hour = new Date().getUTCHours() } = {}) => {
  log("Running hourly sync validation");

  let blogIDs;
  try {
    blogIDs = await Blog.getAllIDs();
  } catch (err) {
    console.error(clfdate(), "OneDrive: Failed to load blog IDs", err);
    return;
  }

  const report = syncReport.create();
  const transfersToResume = [];
  let checkedBlogs = 0;

  for (const blogID of blogIDs) {
    // Every lock is refused while draining; the next hour's run covers the rest
    if (drain.isDraining()) {
      log("Stopped sync validation for the drain");
      break;
    }

    let blog;
    let phase = "validation";

    try {
      blog = await Blog.get({ id: blogID });
      if (!blog || blog.isDisabled || blog.client !== "onedrive") continue;

      // Signed out, a deleted folder and a full OneDrive are the person's
      // doing, not bugs, so there is nothing to walk or report
      if (await syncReport.hasUserSideIssue(blogID, getHealth)) continue;

      const account = await database.get(blogID);
      if (!account) continue;

      // Sites connected before the poller's list existed
      await database.addBlog(blogID);

      if (account.transfer_pending === true) {
        if (canResumeTransfer(account)) transfersToResume.push(blogID);
        continue;
      }

      if (await syncReport.recordStuckLock(report, blog)) continue;

      checkedBlogs += 1;

      // The subscription lasts a month and is renewed every few hours: this
      // only mends one that was lost. An account Microsoft refuses one is
      // polled (poll.js) and asked again daily.
      phase = "subscription";
      await subscriptions.ensure(blogID).catch((err) => {
        console.error(
          clfdate(),
          "OneDrive: Couldn't ensure subscription",
          blogID,
          err
        );
      });

      if (fullResyncHour(blogID) !== hour) {
        phase = "delta sync";
        try {
          await deltaSync(blogID);
        } catch (err) {
          if (err.message !== LOCKED) throw err;
          log("Skipping busy blog", blogID);
          checkedBlogs -= 1;
          continue;
        }
        syncReport.recordChecked(report, blog);
        continue;
      }

      const publish = (...args) => log(blogID, ...args);
      let summary;
      phase = "walk";
      try {
        summary = await resetToBlotWithLock(blogID, publish);
      } catch (err) {
        // A sync is already running and will pick up whatever changed, or a
        // disconnect stopped the walk
        if (err.message === LOCKED || cancelled(err)) {
          log("Skipping busy blog", blogID);
          checkedBlogs -= 1;
          continue;
        }
        throw err;
      }

      if (summary === null) {
        checkedBlogs -= 1;
        continue;
      }

      // A walk that skipped files is reported as an error, and Fix() and the
      // catch-up are skipped for it
      if (!syncReport.recordWalk(report, blog, summary)) continue;

      // Fix() persists parts of the blog it is handed, and the walk may have
      // changed them since the snapshot loaded above
      phase = "fix";
      const current = await Blog.get({ id: blogID });
      if (!current) continue;

      const fixed = await fixBlog(current);
      syncReport.recordFix(report, blog, fixed.report);
      if (fixed.error) syncReport.recordError(report, blog, "fix", fixed.error);

      // Notifications that arrived while the walk held the lock were dropped
      phase = "catch-up sync";
      try {
        await deltaSync(blogID);
      } catch (err) {
        if (err.message !== LOCKED) throw err;
      }

      syncReport.recordChecked(report, blog);
    } catch (err) {
      console.error(
        clfdate(),
        "OneDrive: Error validating sync for blog",
        blogID,
        err
      );
      if (blog) syncReport.recordError(report, blog, phase, err);
    }
  }

  const reported = await syncReport.send(
    report,
    email.ONEDRIVE_SYNC_ISSUE,
    "OneDrive:",
    { client: "onedrive", getHealth }
  );

  log(
    "Sync validation complete",
    `checked=${checkedBlogs}`,
    `issues=${reported}`,
    `transfersToResume=${transfersToResume.length}`
  );

  // Not awaited: a big transfer can outlast the hour. Returned in an object
  // so specs can wait for it.
  return { resuming: resumeTransfers(transfersToResume) };
};

// After a restart: resume transfers a deploy cut short, and sync the sites
// that were syncing when it stopped, since a notification that arrived during
// the restart is gone
const resyncRecentSyncsOnStartup = async () => {
  log("Checking for recent syncs on startup");

  let blogIDs;
  try {
    blogIDs = await Blog.getAllIDs();
  } catch (err) {
    console.error(clfdate(), "OneDrive: Failed to load blog IDs", err);
    return;
  }

  const toSync = [];
  const transfersToResume = [];

  for (const blogID of blogIDs) {
    try {
      const blog = await Blog.get({ id: blogID });
      if (!blog || blog.client !== "onedrive") continue;

      const account = await database.get(blogID);

      // However long ago it started: a transfer can run for hours
      if (!blog.isDisabled && canResumeTransfer(account)) {
        transfersToResume.push(blogID);
        continue;
      }

      if (!account || account.transfer_pending === true) continue;
      if (typeof account.last_sync !== "number") continue;
      if (Date.now() - account.last_sync >= FIFTEEN_MINUTES_IN_MS) continue;
      if (blog.isDisabled) continue;
      if (await syncReport.hasUserSideIssue(blogID, getHealth)) continue;

      toSync.push(blogID);
    } catch (err) {
      console.error(
        clfdate(),
        "OneDrive: Error checking recent sync for blog",
        blogID,
        err
      );
    }
  }

  for (const blogID of toSync) {
    try {
      log("Syncing recent blog", blogID);
      await deltaSync(blogID);
    } catch (err) {
      if (err.message === LOCKED || cancelled(err)) {
        log("Skipping busy blog", blogID);
        continue;
      }
      console.error(clfdate(), "OneDrive: Resync error for blog", blogID, err);
    }
  }

  await resumeTransfers(transfersToResume);
};

// Outside a unit (development, tests) there is one name for every process
const startupJobName = () =>
  "onedrive-resync-recent" + (config.unit ? ":" + config.unit : "");

const startAtStartup = async () => {
  try {
    await onceAtStartup(startupJobName(), resyncRecentSyncsOnStartup);
  } catch (error) {
    console.error(clfdate(), "OneDrive: Startup resync failed", error);
  }
};

module.exports = async function init() {
  log("Scheduling subscription renewal and hourly sync validation");

  scheduleExclusive(
    "onedrive-subscriptions",
    "15 */6 * * *",
    subscriptions.renewAll
  );
  scheduleExclusive("onedrive-validation", "15 * * * *", () =>
    validateAllBlogs()
  );

  // Asks OneDrive what changed for each site without a subscription, in one
  // process at a time
  const polling = startPolling();
  drain.onStart(() => polling.stop());

  // Once per unit per deploy, as for Dropbox
  // Not awaited: it can run for hours
  startAtStartup();
};

// Exposed for tests
module.exports.validateAllBlogs = validateAllBlogs;
module.exports.resyncRecentSyncsOnStartup = resyncRecentSyncsOnStartup;
module.exports.resetToBlotWithLock = resetToBlotWithLock;
module.exports.resumeTransfer = resumeTransfer;
module.exports.resumeTransfers = resumeTransfers;
module.exports.fullResyncHour = fullResyncHour;
module.exports.startupJobName = startupJobName;
