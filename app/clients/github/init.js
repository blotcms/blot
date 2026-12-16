const Blog = require("../../models/blog");
const Entries = require("../../models/entries");
const clfdate = require("../../helper/clfdate");
const drain = require("../../helper/drain");
const email = require("../../helper/email");
const Fix = require("../../sync/fix");
const establishSyncLock = require("../../sync/establishSyncLock");
const syncReport = require("../util/syncReport");
const scheduleExclusive = require("../util/scheduleExclusive");
const { measure: measureEventLoop } = require("../../helper/eventLoopMonitor");
const database = require("./database");
const pull = require("./sync/pull");
const access = require("./access");
const sites = require("./events/sites");

// The hourly check, at 15 minutes past: for each site on GitHub it compares
// the folder with the branch and reports what it had to change, since a
// webhook that never arrived (or a push that came while GitHub or Blot was
// down) would otherwise go unnoticed. It follows Dropbox's sweep (see
// clients/util/syncReport.js for the contract every client's sweep keeps):
//
// - A site synced in the last hour is compared file by file (a full pull); a
//   quieter one only from the commit it last synced (an incremental pull).
//   Either finding changes counts as a missed webhook and is reported.
// - Fix() runs after a full pull that didn't fail, outside the lock.
// - A site whose lock is held is skipped until next hour.
//
// The sweep's own pulls don't stamp last_sync, which is what marks a site as
// recently synced by a push: refreshing it would keep every site eligible
// for the file by file comparison forever.

const getHealth = require("./getHealth");
const ONE_HOUR_IN_MS = 60 * 60 * 1000;

const getBlog = (by) => Blog.get(by);
// getAllTotal, not getTotal: Fix()'s entry-ghosts scans every entry
const getEntryTotal = (blogID) => Entries.getAllTotal(blogID);

const logLag = (
  blogID,
  phase,
  entryCount,
  { durationMs, maxLagMs, p99LagMs }
) => {
  console.log(
    clfdate(),
    "GitHub: validation lag",
    blogID,
    phase,
    `duration=${durationMs}ms`,
    `maxLag=${maxLagMs}ms`,
    `p99Lag=${p99LagMs}ms`,
    `entries=${entryCount == null ? "unknown" : entryCount}`
  );
};

// Never rejects: resolves with Fix's error and report, which can be partial
const fixBlog = async (blog) => {
  try {
    return { error: null, report: await Fix(blog) };
  } catch (error) {
    console.error(clfdate(), "GitHub: Fix error for blog", blog.id, error);
    return { error, report: error.report };
  }
};

// Whether the person who connected the site can still push to its
// repository (access.js). Resolves to true when they can't, so the site's
// pull is skipped: the record is marked ACCESS_LOST (keeping since when),
// and cleared again once they can. A site in setup, or with another error,
// is left alone, as is any site when GitHub couldn't say. Runs before the
// user-side check below, which would otherwise skip an ACCESS_LOST site
// for ever.
const lostAccess = async (blogID) => {
  const record = await database.get(blogID);

  if (
    !record ||
    !record.repo_id ||
    record.preparing ||
    (record.error && record.error !== "ACCESS_LOST")
  )
    return false;

  const result = await access.check(blogID, record);

  if (result === "lost") {
    if (record.error !== "ACCESS_LOST")
      console.log(clfdate(), "GitHub: access lost", blogID);
    await sites.mark(blogID, "ACCESS_LOST");
    return true;
  }

  if (result === "granted" && record.error === "ACCESS_LOST") {
    console.log(clfdate(), "GitHub: access back", blogID);
    await sites.clear(blogID, "ACCESS_LOST");
    return false;
  }

  return record.error === "ACCESS_LOST";
};

const hasRecentSync = (record) =>
  !!record &&
  typeof record.last_sync === "number" &&
  Date.now() - record.last_sync <= ONE_HOUR_IN_MS;

// Pulls under the blog's folder lock. Resolves to the walk's summary. A held
// lock rejects with "Failed to acquire folder lock", and a disconnect that
// seizes the lock stops the walk (folder.signal).
const pullWithLock = async (blogID, full) => {
  const { folder, done } = await establishSyncLock(blogID);
  let error = null;

  try {
    return await folder.run(() =>
      pull(blogID, {
        status: folder.status,
        log: folder.log,
        signal: folder.signal,
        queue: folder.queue,
        expect: folder.expect,
        full,
        stampLastSync: false,
      })
    );
  } catch (err) {
    error = err;
    throw err;
  } finally {
    await done(error).catch((err) => {
      if (err !== error)
        console.error(clfdate(), "GitHub: Error releasing lock", blogID, err);
    });
  }
};

const validateAllBlogs = async () => {
  console.log(clfdate(), "GitHub: Running hourly sync validation");

  let blogIDs;

  try {
    blogIDs = await Blog.getAllIDs();
  } catch (err) {
    console.error(clfdate(), "GitHub: Failed to load blog IDs", err);
    return;
  }

  const report = syncReport.create();
  let checkedBlogs = 0;

  for (const blogID of blogIDs) {
    // Every lock is refused while draining; the next hour's run covers the rest
    if (drain.isDraining()) {
      console.log(clfdate(), "GitHub: Stopped sync validation for the drain");
      break;
    }

    let blog;
    let phase = "validation";

    try {
      blog = await getBlog({ id: blogID });
      if (!blog || blog.isDisabled || blog.client !== "github") continue;

      // The person who connected it can no longer push to the repository
      if (await lostAccess(blogID)) continue;

      // Revoked access or a missing repository is the person's doing
      if (await syncReport.hasUserSideIssue(blogID, getHealth)) {
        continue;
      }

      // Before the recency filter: a lock held over an hour belongs to a site
      // that no longer looks recently synced
      if (await syncReport.recordStuckLock(report, blog)) continue;

      const record = await database.get(blogID);

      // Not set up yet, no repository chosen, or setup's first copy hasn't
      // finished or failed (setup/transfer.js decides which side's files
      // win, and Try again runs it again)
      if (
        !record ||
        !record.repo_id ||
        record.preparing ||
        record.error === "SETUP_FAILED"
      )
        continue;

      checkedBlogs += 1;

      const full = hasRecentSync(record);
      const entryCount = await getEntryTotal(blogID).catch(() => null);
      const stopWalkMeasure = measureEventLoop();
      let summary;
      phase = "walk";

      try {
        summary = await pullWithLock(blogID, full);
        logLag(blogID, "walk", entryCount, stopWalkMeasure());
      } catch (err) {
        stopWalkMeasure();
        // A sync is running and will pick up whatever changed, or a
        // disconnect stopped the walk
        if (
          err.message === "Failed to acquire folder lock" ||
          err.name === "AbortError"
        ) {
          console.log(clfdate(), "GitHub: Skipping busy blog", blogID);
          checkedBlogs -= 1;
          continue;
        }
        // Disabled since the sweep started, setup began meanwhile, or the
        // site lost access
        if (
          /^Cannot sync blog/.test(err.message) ||
          err.code === "GITHUB_SETUP_INCOMPLETE" ||
          err.code === "GITHUB_ACCESS_LOST"
        ) {
          checkedBlogs -= 1;
          continue;
        }
        throw err;
      }

      // A walk that skipped files reports a walk error (and the changes it
      // did apply), and Fix() is skipped for it
      if (!syncReport.recordWalk(report, blog, summary)) continue;

      // Fix() only follows a walk of every file: an incremental one says
      // nothing about the rest of the folder
      if (!full) {
        syncReport.recordChecked(report, blog);
        continue;
      }

      // The walk may have just added a menu page, which Fix() would drop
      // from a snapshot loaded before it
      phase = "fix";
      const current = await getBlog({ id: blogID });
      if (!current) continue;

      const stopFixMeasure = measureEventLoop();
      try {
        const fixed = await fixBlog(current);
        syncReport.recordFix(report, blog, fixed.report);
        if (fixed.error) {
          syncReport.recordError(report, blog, "fix", fixed.error);
        }
        syncReport.recordChecked(report, blog);
      } finally {
        logLag(blogID, "fix", entryCount, stopFixMeasure());
      }
    } catch (err) {
      console.error(
        clfdate(),
        "GitHub: Error validating sync for blog",
        blogID,
        err
      );
      if (blog) syncReport.recordError(report, blog, phase, err);
    }
  }

  const reported = await syncReport.send(
    report,
    email.GITHUB_SYNC_ISSUE,
    "GitHub:",
    { client: "github", getHealth }
  );

  console.log(
    clfdate(),
    "GitHub: Sync validation complete",
    `checked=${checkedBlogs}`,
    `issues=${reported}`
  );
};

module.exports = async function init() {
  console.log(clfdate(), "GitHub: Scheduling hourly sync validation");
  // One process per hour runs the sweep, and a sweep that outlasts the hour
  // is not overlapped by the next one
  scheduleExclusive("github-validation", "15 * * * *", validateAllBlogs);
};

// Exposed for tests
module.exports.validateAllBlogs = validateAllBlogs;
