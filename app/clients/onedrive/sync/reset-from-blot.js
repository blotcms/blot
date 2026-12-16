const fs = require("fs-extra");
const { posix } = require("path");
const clfdate = require("../../../helper/clfdate");
const storage = require("../../../storage/folder");
const shouldIgnoreFile = require("../../util/shouldIgnoreFile");
const resolveCaseConflicts = require("../../util/resolveCaseConflicts");
const statusPath = require("../../util/statusPath");
const { createProgress } = require("../../util/resyncProgress");
const validName = require("../util/validName");
const { SOURCES, classify } = require("../util/classifyError");
const persistError = require("../util/persistError");
const resolve = require("./resolve");
const {
  run,
  enumerate,
  localListing,
  localMatches,
  hexOf,
  cancelled,
  hashes,
} = require("./index");

const database = () => require("../database");
const Graph = (...args) => require("../util/graph")(...args);

function incomplete(failed) {
  const error = new Error(
    `${failed} file${failed === 1 ? "" : "s"} couldn't be uploaded to OneDrive`
  );
  error.code = "ONEDRIVE_TRANSFER_INCOMPLETE";
  return error;
}

// "/a b/c" -> "/a%20b/c", for a Graph path address (items/{id}:/a/b:)
function encodePath(path) {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

// Creates a folder by its path inside the site's folder. One already there
// is fine.
async function createFolder(graph, folderID, path) {
  const parent = posix.dirname(path);
  const name = posix.basename(path);
  const target =
    parent === "/"
      ? `/me/drive/items/${encodeURIComponent(folderID)}/children`
      : `/me/drive/items/${encodeURIComponent(folderID)}:${encodePath(parent)}:/children`;

  try {
    await graph.request("POST", target, {
      body: {
        name,
        folder: {},
        "@microsoft.graph.conflictBehavior": "fail",
      },
    });
  } catch (err) {
    if (err && err.status === 409) return;
    throw err;
  }
}

// The first transfer, under the caller's lock (folder is the lock's): uploads
// every file in Blot's folder to the site's OneDrive folder, then lists the
// OneDrive folder in full so the item map and delta link match it, then sets
// transfer_pending false. Files OneDrive already has with the same bytes
// (a transfer resumed after a deploy) aren't uploaded again. Placeholders,
// ignored names and names OneDrive refuses are skipped. Anything OneDrive has
// that Blot lacks (a folder reused from before) is downloaded, never removed.
//
// A file that fails leaves transfer_pending true and rejects with code
// ONEDRIVE_TRANSFER_INCOMPLETE; an error the person must fix (sign-in, a full
// OneDrive) is stored on the account and rejects as itself.
async function resetFromBlot(blogID, folder, options = {}) {
  const signal = options.signal || folder.signal;
  const status = folder.status || (() => {});
  const log = (...args) => console.log(clfdate(), "OneDrive:", blogID, ...args);

  const account = await database().get(blogID);

  if (!account || !account.folder_id) {
    throw new Error("This site is not connected to OneDrive");
  }

  const folderID = account.folder_id;

  let graph;

  try {
    graph = await Graph(blogID, { signal });
  } catch (err) {
    if (!cancelled(err, signal)) await persistError(blogID, err, SOURCES.AUTH);
    throw err;
  }

  // OneDrive can't hold two names which differ only in case, so rename the
  // second of each pair in Blot's folder first
  await resolveCaseConflicts(
    blogID,
    (...args) => status(args.join(" ")),
    folder.update,
    signal,
    shouldIgnoreFile
  );

  // What OneDrive has already
  let remote;

  try {
    const listed = await enumerate(graph, folderID, null, signal);
    remote = resolve.listing(
      resolve.applyDelta(new Map(), listed.items, folderID).items,
      folderID
    );
  } catch (err) {
    if (cancelled(err, signal)) throw err;
    await persistError(blogID, err, SOURCES.DELTA);
    throw err;
  }

  const local = await localListing(blogID, signal);
  const files = [...local].filter(([, entry]) => !entry.dir);
  const progress = createProgress(files.length, status);
  const known = await hashes.load(blogID);
  const knownFn = async () => known;
  let failed = 0;

  // Folders with no file anywhere inside them aren't made by any upload
  const supported = (path) => !shouldIgnoreFile(path) && validName(path);
  const emptyDirs = [...local]
    .filter(([path, entry]) => entry.dir && supported(path))
    .map(([path]) => path)
    .filter(
      (dir) =>
        !files.some(
          ([path, entry]) =>
            path.startsWith(dir + "/") && !entry.placeholder && supported(path)
        )
    )
    .sort((a, b) => a.split("/").length - b.split("/").length);

  try {
    for (const [path, entry] of files) {
      if (signal) signal.throwIfAborted();

      if (entry.placeholder || !supported(path)) {
        progress.publish("Skipping", path, false, 1, "not supported");
        continue;
      }

      const there = remote.get(path);

      if (
        there &&
        !there.dir &&
        (await localMatches(blogID, path, there, knownFn))
      ) {
        progress.publishThrottled("Syncing", path);
        continue;
      }

      progress.publish("Uploading", path);

      try {
        const item = await storage.withLocal(
          blogID,
          path,
          (localPath, { size }) =>
            graph.upload(
              folderID,
              path.slice(1),
              fs.createReadStream(localPath),
              size
            )
        );
        const hash =
          item && item.file && item.file.hashes
            ? item.file.hashes.quickXorHash
            : null;
        if (hash) {
          const { sha1 } = await storage.stat(blogID, path, { sha1: true });
          if (sha1) known.set(sha1, hexOf(hash));
        }
      } catch (err) {
        if (cancelled(err, signal)) throw err;
        if (classify(err, SOURCES.APPLY).persist) {
          await persistError(blogID, err, SOURCES.APPLY);
          throw err;
        }
        failed++;
        log("Couldn't upload", path, err);
        progress.note(`Couldn't upload ${statusPath(path)}`);
      }
    }

    for (const dir of emptyDirs) {
      if (signal) signal.throwIfAborted();
      if (remote.has(dir)) continue;

      try {
        progress.note(`Creating folder ${statusPath(dir)}`);
        await createFolder(graph, folderID, dir);
      } catch (err) {
        if (cancelled(err, signal)) throw err;
        if (classify(err, SOURCES.APPLY).persist) {
          await persistError(blogID, err, SOURCES.APPLY);
          throw err;
        }
        failed++;
        log("Couldn't create folder", dir, err);
        progress.note(`Couldn't create folder ${statusPath(dir)}`);
      }
    }
  } finally {
    await known.save({ complete: false });
  }

  if (failed) throw incomplete(failed);

  // List the folder in full, saving the item map and delta link. Nothing is
  // removed from Blot's folder; anything only OneDrive has is downloaded.
  let summary;

  try {
    summary = await run(blogID, {
      graph,
      account,
      signal,
      log,
      status,
      mark: (path, modified) =>
        typeof folder.queue === "function"
          ? folder.queue(
              path,
              modified ? { modified, since: "onedrive-modified" } : undefined
            )
          : folder.update(path),
      full: true,
      keepLocal: true,
      stampLastSync: false,
    });
  } catch (err) {
    if (cancelled(err, signal)) throw err;
    await persistError(blogID, err, err.source || SOURCES.APPLY);
    throw err;
  }

  if (summary.failed) throw incomplete(summary.failed);

  if (signal) signal.throwIfAborted();
  await database().set(blogID, { transfer_pending: false });

  progress.finish("Finished transferring folder");

  return summary;
}

module.exports = resetFromBlot;
