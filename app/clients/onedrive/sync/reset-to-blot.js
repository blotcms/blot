const clfdate = require("../../../helper/clfdate");
const statusPath = require("../../util/statusPath");
const { SOURCES } = require("../util/classifyError");
const persistError = require("../util/persistError");
const { run, cancelled } = require("./index");

const database = () => require("../database");
const Graph = (...args) => require("../util/graph")(...args);

// The client's resync export, under the caller's lock: lists everything in
// the site's OneDrive folder afresh (no stored delta link) and makes Blot's
// folder match it. Files OneDrive lacks are removed, files Blot lacks or has
// with other bytes are downloaded, and update(path) builds each changed path
// there and then. Resolves to a summary for clients/util/countChanges:
// { downloaded, removed, createdDirs, modifiedDuringWalk, changedDuringWalk,
// failed, skipped, moved, firstError }. The new item map and delta link are
// saved at the end, unless a path failed.
//
// signal (the lock's) stops it between steps and cuts off its requests.
async function resetToBlot(blogID, publish, update, signal) {
  if (!publish)
    publish = (...args) => {
      console.log(clfdate() + " OneDrive:", args.join(" "));
    };

  const startedAt = Date.now();
  const account = await database().get(blogID);

  if (!account || !account.folder_id) {
    throw new Error("This site is not connected to OneDrive");
  }

  // Until the first transfer has finished, OneDrive lacks files Blot has, so
  // it can't be the source of truth: this resync would remove them
  if (account.transfer_pending) {
    const error = new Error(
      "OneDrive hasn't received all of this site's files yet, so it can't be used to resync without removing files that were never uploaded. Retry the transfer from the OneDrive settings page, or disconnect, then try again."
    );
    error.code = "ONEDRIVE_TRANSFER_INCOMPLETE";
    throw error;
  }

  let graph;

  try {
    graph = await Graph(blogID, { signal });
  } catch (err) {
    if (!cancelled(err, signal)) await persistError(blogID, err, SOURCES.AUTH);
    throw err;
  }

  publish("Syncing folder from OneDrive to Blot");

  try {
    return await run(blogID, {
      graph,
      account,
      signal,
      log: (...args) => console.log(clfdate(), "OneDrive:", blogID, ...args),
      status: publish,
      mark: async (path) => {
        if (typeof update !== "function") return;
        try {
          await update(path);
        } catch (err) {
          if (cancelled(err, signal)) throw err;
          publish("Couldn't build", statusPath(path));
        }
      },
      full: true,
      counted: true,
      startedAt,
      // last_sync marks a sync a webhook started
      stampLastSync: false,
    });
  } catch (err) {
    if (cancelled(err, signal)) throw err;
    await persistError(blogID, err, err.source || SOURCES.APPLY);
    throw err;
  }
}

module.exports = resetToBlot;
