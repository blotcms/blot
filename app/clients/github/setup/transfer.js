const Sync = require("../../../sync");
const storage = require("../../../storage/folder");
const clfdate = require("../../../helper/clfdate");
const drafts = require("../../../sync/update/drafts");
const statusPath = require("../../util/statusPath");
const api = require("../api");
const database = require("../database");
const commitChanges = require("../commit");
const pull = require("../sync/pull");
const sync = require("../sync");
const { blotFiles, MAX_FILE_BYTES } = require("./files");

// The first copy between a site's folder and its folder in the repository,
// started when the person has chosen the repository and, if both sides
// have files, which side to keep (#3354, "Setup" step 5).
//
//   transfer(blogID, direction)
//
// direction is "github" (Blot's folder becomes the repository's: a full pull
// downloads what differs and removes what isn't there), "blot" (one commit
// makes the repository's folder exactly Blot's files, then a full pull
// records the tip, finding every file in place by its hash) or "none" (both
// sides are empty: only the tip is recorded).
//
// It runs under the folder lock, in the background: callers don't wait for
// it (start() below), and it never rejects. It ends with preparing and error
// cleared and one more sync (for a push while it ran), or, if it failed, preparing cleared and error SETUP_FAILED, which
// the site's page shows with a Try again button (routes/dashboard.js). A
// disconnect meanwhile seizes the lock and drops the record: that is not a
// failure, and the record is left as the disconnect left it.

const SETUP_FAILED = "SETUP_FAILED";

// The lock is held by a sync (a webhook, the hourly check) for seconds,
// rarely more: try a few times, then fail the setup
const LOCK_ATTEMPTS = 6;
const settings = { lockRetryMs: 5000 };

// What the transfer calls, so specs can stand in for them
const steps = {
  pull: (...args) => pull(...args),
  commit: (...args) => commitChanges(...args),
  sync: (blogID) => sync.followUps.run(blogID),
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isLockError = (err) =>
  err &&
  (err.message === "Failed to acquire folder lock" ||
    (err.cause && err.cause.code === "ELOCKED"));

function log(blogID, ...args) {
  console.log(clfdate(), "GitHub:", blogID, ...args);
}

async function transfer(blogID, direction) {
  let signal;

  try {
    for (let attempt = 1; ; attempt++) {
      try {
        await Sync(blogID, async (folder) => {
          signal = folder.signal;
          await copy(blogID, direction, folder);
        });
        break;
      } catch (err) {
        if (!isLockError(err) || attempt >= LOCK_ATTEMPTS) throw err;
        await sleep(settings.lockRetryMs);
      }
    }
  } catch (err) {
    if (signal && signal.aborted) {
      log(blogID, "Setup cancelled");
      return;
    }
    log(blogID, "Setup failed", err);
    await mark({ preparing: 0, error: SETUP_FAILED });
    return;
  }

  if (!(await mark({ preparing: 0, error: "" }))) return;

  // A push while the copy ran wasn't synced (sync/index.js skips a site in
  // setup), and the copy read the tip as it started: sync once more, through
  // the follow-ups, so a sync holding the lock leaves this one for later
  try {
    await steps.sync(blogID);
  } catch (err) {
    log(blogID, "Sync after setup failed", err);
  }

  // Only a site still being set up: a disconnect has dropped the record, and
  // saving to it would bring a part of it back. Resolves to whether it saved.
  async function mark(changes) {
    try {
      const record = await database.get(blogID);
      if (!record || !record.preparing) return false;
      await database.set(blogID, changes);
      return true;
    } catch (err) {
      log(blogID, "Could not save the end of setup", err);
      return false;
    }
  }
}

async function copy(blogID, direction, folder) {
  const { signal } = folder;

  if (direction === "none") {
    // Both sides are empty and the folder may not be in the repository yet:
    // nothing to download, only the tip to record
    const record = await database.get(blogID);
    const token = await api.installationToken(record.installation_id, {
      signal,
    });
    let tip;
    try {
      tip = await api.getBranch(
        token,
        record.owner,
        record.repo,
        record.branch,
        { signal }
      );
    } catch (err) {
      if (err.code !== "GITHUB_NOT_FOUND") throw err;
    }
    await database.set(blogID, {
      last_commit_sha: tip ? tip.sha : "",
      last_sync: Date.now(),
    });
    return;
  }

  // The drafts among the files copied to GitHub, whose previews were left
  // out of the commit and are removed by the pull below
  let draftPaths = [];

  if (direction === "blot") draftPaths = await upload(blogID, folder);
  else if (direction !== "github") {
    throw new Error("Unknown direction: " + direction);
  }

  await steps.pull(blogID, {
    status: folder.status,
    log: folder.log,
    signal,
    queue: folder.queue,
    expect: folder.expect,
    full: true,
    setup: true,
  });

  // A pull that can't read the repository saves that on the record and
  // returns, which would leave the setup looking done
  const record = await database.get(blogID);
  if (record && ["SOURCE_MISSING", "REAUTH_REQUIRED"].includes(record.error)) {
    throw new Error("Could not read the repository: " + record.error);
  }

  // Build the drafts again to write their previews, which the pull removed
  // from Blot's folder because GitHub has none. Queued after the pull so
  // each build comes after the removal of its preview.
  for (const path of draftPaths) {
    await folder.queue(path, { since: "github-setup" });
  }
}

// One commit makes the repository's folder exactly Blot's files, each read
// as it is uploaded. A file too large for GitHub stops the setup before
// anything changes: the full pull after the commit would delete it from
// Blot's folder, since GitHub would never have it.
//
// Resolves to the paths of the drafts among the files, to build again once
// the pull has removed their previews.
async function upload(blogID, folder) {
  const changes = [];
  const draftPaths = [];

  for await (const path of blotFiles(blogID)) {
    if ((await storage.stat(blogID, path)).size > MAX_FILE_BYTES) {
      folder.status(`Can’t copy ${statusPath(path)} to GitHub: over 100 MB`);
      const err = new Error("Too large for GitHub: " + path);
      err.code = "GITHUB_FILE_TOO_LARGE";
      throw err;
    }
    changes.push({ path, read: () => storage.read(blogID, path) });
    if (await drafts.isDraft(blogID, path)) draftPaths.push(path);
  }

  if (!changes.length) return draftPaths;

  await steps.commit(blogID, changes, {
    replace: true,
    message: "Add files from Blot",
    signal: folder.signal,
    progress: (done, total, path) =>
      folder.status(`(${done}/${total}) Uploading ${statusPath(path)}`),
  });

  return draftPaths;
}

// Starts the transfer without waiting for it
function start(blogID, direction) {
  (async () => {
    try {
      await transfer(blogID, direction);
    } catch (err) {
      log(blogID, "Setup transfer error", err);
    }
  })();
}

module.exports = transfer;
module.exports.transfer = transfer;
module.exports.start = start;
module.exports.settings = settings;
module.exports.steps = steps;
module.exports.SETUP_FAILED = SETUP_FAILED;
