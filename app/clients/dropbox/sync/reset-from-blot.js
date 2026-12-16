const storage = require("../../../storage/folder");
const hashes = require("../util/hashes");
const localContentHash = require("../util/localContentHash");
const join = require("path").join;
const clfdate = require("../../../helper/clfdate");
const statusPath = require("../../util/statusPath");
const upload = require("../util/upload");
const {
  isDotfileOrDotfolder,
  INSUFFICIENT_SPACE_ERROR_CODE,
} = require("../util/constants");
const set = (...args) => require("../database").set(...args);
const persistError = require("../util/persistError");
const { SOURCES, classify } = require("../util/classifyError");
const tagSource = require("../util/tagSource");
const resolveCaseConflicts = require("../../util/resolveCaseConflicts");
const loadClient = require("../util/loadClient");
const cancelled = require("../util/cancelled");

const createClient = async (blogID, signal) => {
  const { error, client, account } = await loadClient(blogID, { signal });
  if (error) throw error;
  return [client, account];
};

const ABORT_ERROR_MESSAGE = "Dropbox reset aborted";

function abortIfRequested(signal) {
  if (signal && signal.aborted) {
    const error = new Error(ABORT_ERROR_MESSAGE);
    error.name = "AbortError";
    throw error;
  }
}

function log() {
  const args = Array.prototype.slice.call(arguments);
  console.log(clfdate() + " Dropbox:", args.join(" "));
}

// Counts every local file and subdirectory (not the root) so folder
// creation and file transfers both advance the progress bar.
async function countLocalItems(blogID, dir, signal) {
  abortIfRequested(signal);

  const contents = await storage.listNames(blogID, dir);
  let total = 0;

  for (const { name, isDirectory } of contents) {
    abortIfRequested(signal);

    const path = join(dir, name);
    if (isDotfileOrDotfolder(path)) continue;

    total += 1;

    if (isDirectory) {
      total += await countLocalItems(blogID, path, signal);
    }
  }

  return total;
}

// Records the size on disk of every local file (not folders), keyed by its
// lowercased path relative to the blog folder (Dropbox paths are
// case-insensitive), so the pre-flight check below can work out how many
// bytes this transfer will add to Dropbox.
async function listLocalSizes(blogID, dir, signal, sizes = new Map()) {
  abortIfRequested(signal);

  const contents = await storage.listAll(blogID, dir);

  for (const { name, isDirectory, size } of contents) {
    abortIfRequested(signal);

    const path = join(dir, name);
    if (isDotfileOrDotfolder(path)) continue;

    if (isDirectory) {
      await listLocalSizes(blogID, path, signal, sizes);
    } else {
      sizes.set(path.toLowerCase(), size);
    }
  }

  return sizes;
}

// Returns the user's free space in bytes, or null if it can't be determined
// (an unrecognized allocation shape, or the request itself failing) so the
// caller can treat "unknown" as "don't block the transfer".
async function getFreeSpaceBytes(client) {
  let result;

  try {
    ({ result } = await client.usersGetSpaceUsage());
  } catch (e) {
    log(
      "Failed to check Dropbox space usage, skipping pre-flight check",
      e.message
    );
    return null;
  }

  const { used, allocation } = result || {};
  if (typeof used !== "number" || !allocation) return null;

  if (
    allocation[".tag"] === "individual" &&
    typeof allocation.allocated === "number"
  ) {
    return allocation.allocated - used;
  }

  if (allocation[".tag"] === "team") {
    // A team admin can cap how much of the shared pool each member may use,
    // but user_within_team_space_allocated is only a real ceiling when
    // user_within_team_space_limit_type is "stop_sync" - Dropbox's own docs
    // say that's the only one of the three where "Dropbox file sync will
    // stop after the limit is reached" (see MemberSpaceLimitType in the
    // SDK's type definitions). "off" (no limit) and "alert_only" (a
    // notification-only soft limit - sync keeps working past it) both mean
    // the real constraint is the shared team pool, same as when no per-user
    // allocation is set at all.
    const limitType =
      allocation.user_within_team_space_limit_type &&
      allocation.user_within_team_space_limit_type[".tag"];

    const teamFree =
      typeof allocation.allocated === "number" &&
      typeof allocation.used === "number"
        ? allocation.allocated - allocation.used
        : null;

    // A stop_sync member is bound by both their own cap and the shared pool.
    if (
      limitType === "stop_sync" &&
      typeof allocation.user_within_team_space_allocated === "number" &&
      allocation.user_within_team_space_allocated > 0
    ) {
      const memberFree = allocation.user_within_team_space_allocated - used;
      return teamFree === null ? memberFree : Math.min(memberFree, teamFree);
    }

    return teamFree;
  }

  // allocation[".tag"] === "other", or a shape we don't recognize - don't
  // block setup over something we can't confidently evaluate.
  return null;
}

// Records the size of every file already under `root` in Dropbox, keyed the
// same way as listLocalSizes. A retry after a partial transfer finds most
// files already at their destination, so only the growth of each file
// counts against free space. Stale remote files that walk() will delete
// are deliberately not credited: walk() may upload into a folder before it
// reaches (and cleans up) the one holding them, so that space can't be
// relied on during the transfer.
// remoteReaddir is defined further down this file (const, module scope) -
// safe to reference here since this only runs once the module has finished
// loading.
async function listRemoteSizes(client, root, dir, signal, sizes = new Map()) {
  abortIfRequested(signal);

  let items;
  try {
    items = await remoteReaddir(client, dir, signal);
  } catch (e) {
    // Best-effort, same as getFreeSpaceBytes above: if we can't list what's
    // already there, treat it as nothing (the conservative choice).
    log(
      "Failed to list existing Dropbox folder contents for quota check",
      e.message
    );
    return sizes;
  }

  const prefix = root === "/" ? "" : root.toLowerCase();

  for (const item of items) {
    abortIfRequested(signal);
    if (item.is_directory) {
      await listRemoteSizes(client, root, item.path_display, signal, sizes);
    } else if (typeof item.size === "number") {
      const path = (item.path_lower || item.path_display.toLowerCase()).slice(
        prefix.length
      );
      sizes.set(path, item.size);
    }
  }

  return sizes;
}

function insufficientSpaceError(message) {
  const error = new Error(message);
  error.code = "DROPBOX_INSUFFICIENT_SPACE";
  return error;
}

function publishTransferStatus(progress, publish, path) {
  if (!progress) {
    publish("Uploading " + statusPath(path));
    return;
  }

  progress.current += 1;
  publish(
    "(" +
      progress.current +
      "/" +
      progress.total +
      ") Uploading " +
      statusPath(path)
  );
}

// options.keepDropbox resumes a transfer a deploy or crash cut short, with no
// one watching: what is on Dropbox may be the person's own writing, added or
// edited while the transfer was paused. It only uploads what Dropbox lacks:
// nothing on Dropbox is deleted, and a file there that differs from Blot's
// is left as it is (init.js then brings Dropbox's side into Blot).
async function resetFromBlot(blogID, publish, signal, update, options = {}) {
  if (!publish)
    publish = function () {
      log.apply(null, arguments);
    };

  abortIfRequested(signal);

  // if (signal.aborted) return;
  // // this could become verify.fromBlot
  // await uploadAllFiles(account, folder, signal);

  // if (signal.aborted) return;
  // const account = await get(blogID);
  abortIfRequested(signal);

  let client, account;
  try {
    [client, account] = await createClient(blogID, signal);
  } catch (err) {
    if (!cancelled(err, signal)) await persistError(blogID, err, SOURCES.AUTH);
    throw err;
  }

  try {
    await resetFromBlotWithClient(
      blogID,
      publish,
      signal,
      client,
      account,
      update,
      options
    );
  } catch (err) {
    if (!cancelled(err, signal)) {
      await persistError(blogID, err, SOURCES.APPLY);
    }
    throw err;
  }
}

// A failed upload is logged and skipped, unless retrying can never
// help (revoked access, full storage): that must fail the resync.
function rethrowIfDurable(err) {
  if (cancelled(err)) throw err;

  const classified = classify(err, SOURCES.APPLY);
  if (!classified.persist) return;

  // Running out of space mid-transfer is the same durable condition the
  // pre-flight check guards against (classify normalizes both the
  // pre-flight 409 and an upload's insufficient_space failure to status
  // 507) - tag it the same way so callers checking error.code see one
  // consistent shape instead of only the pre-flight check's synthesized
  // error carrying it. Mutate rather than replace: the outer catch in
  // resetFromBlot still needs the original status/tag intact to classify
  // and persist this error via persistError.
  if (classified.status === 507 && !err.code) {
    err.code = "DROPBOX_INSUFFICIENT_SPACE";
  }

  throw err;
}

async function resetFromBlotWithClient(
  blogID,
  publish,
  signal,
  client,
  account,
  update,
  { keepDropbox = false } = {}
) {
  abortIfRequested(signal);

  // Dropbox is case-insensitive, so two paths in the blog folder that
  // differ only by case (a.txt and A.txt) would overwrite each other or
  // fail to upload. Rename the losers (same as the iCloud initial transfer)
  // before anything is counted or uploaded.
  publish("Resolving case conflicts");
  await resolveCaseConflicts(
    blogID,
    publish,
    update,
    signal,
    isDotfileOrDotfolder
  );
  abortIfRequested(signal);

  let dropboxRoot = "/";
  // Load the path to the blog folder root position in Dropbox
  if (account.folder_id) {
    abortIfRequested(signal);

    const { result } = await tagSource(
      SOURCES.DELTA,
      client.filesGetMetadata({ path: account.folder_id })
    );

    abortIfRequested(signal);
    const { path_display } = result;
    if (path_display) {
      dropboxRoot = path_display;
      abortIfRequested(signal);
      await set(blogID, { folder: path_display });
      abortIfRequested(signal);
    }
  }

  // It's import that these args match those used in delta.js
  // A way to quickly get a cursor for the folder's state.
  // From the docs:
  // https://dropbox.github.io/dropbox-sdk-js/Dropbox.html
  // Unlike list_folder, list_folder/get_latest_cursor doesn't
  // return any entries. This endpoint is for app which only
  // needs to know about new files and modifications and doesn't
  // need to know about files that already exist in Dropbox.
  // Route attributes: scope: files.metadata.read
  abortIfRequested(signal);

  const {
    result: { cursor },
  } = await tagSource(
    SOURCES.DELTA,
    client.filesListFolderGetLatestCursor({
      path: account.folder_id || "",
      include_deleted: true,
      recursive: true,
    })
  );

  abortIfRequested(signal);

  publish("Counting files...");
  const total = await countLocalItems(blogID, "/", signal);
  const progress = total > 0 ? { current: 0, total: total } : null;
  log("counted " + total + " local files and folders to transfer");

  abortIfRequested(signal);

  // Pre-flight quota check: work out roughly how much we're about to upload
  // and bail before touching Dropbox at all if there's clearly not enough
  // room. See the DATA LOSS note above resetToBlot's deletion logic in
  // sync/reset-to-blot.js - if we start uploading anyway and run out of
  // space partway through, resetToBlot later treats the files we never
  // managed to upload as "deleted on Dropbox" and removes them from Blot.
  publish("Checking Dropbox storage space...");
  const [localSizes, freeSpaceBytes, remoteSizes] = await Promise.all([
    listLocalSizes(blogID, "/", signal),
    getFreeSpaceBytes(client),
    listRemoteSizes(client, dropboxRoot, dropboxRoot, signal),
  ]);

  abortIfRequested(signal);

  // Bytes this transfer adds to Dropbox: each local file's size minus
  // whatever already sits at the same path (see listRemoteSizes).
  // keepDropbox leaves any file already on Dropbox as it is, so only the
  // files Dropbox lacks add anything.
  let netBytesToUpload = 0;
  for (const [path, size] of localSizes) {
    if (keepDropbox && remoteSizes.has(path)) continue;
    netBytesToUpload += Math.max(0, size - (remoteSizes.get(path) || 0));
  }

  // freeSpaceBytes can be negative if the account is already over quota
  // (used > allocated) - clamp it to 0 before comparing so a retry that
  // needs zero additional bytes (everything's already on Dropbox) isn't
  // rejected forever just because the account happens to be over quota for
  // reasons unrelated to this transfer.
  if (
    typeof freeSpaceBytes === "number" &&
    netBytesToUpload > 0 &&
    netBytesToUpload > Math.max(0, freeSpaceBytes)
  ) {
    log(
      "Not enough free space in Dropbox to transfer this folder:",
      netBytesToUpload,
      "bytes needed,",
      freeSpaceBytes,
      "bytes free"
    );
    await set(blogID, { error_code: INSUFFICIENT_SPACE_ERROR_CODE });
    throw insufficientSpaceError(
      "Dropbox does not have enough free space to transfer this blog's folder"
    );
  }

  // Failed uploads that aren't due to running out of space (e.g. a
  // persistent network error even after retry.js's 6 attempts). We still
  // try to transfer everything else, but we must not report success at the
  // end if any of these happened - a "successful" reset-from-blot is what
  // tells later code (resetToBlot / hourly validation) it's safe to treat
  // Dropbox as the source of truth and delete local files with no Dropbox
  // counterpart.
  const failures = [];

  // Shared by both upload sites below. A durable error (revoked access,
  // full storage, missing folder) means every subsequent upload will fail
  // the same way, so rethrowIfDurable stops the whole transfer immediately
  // rather than continuing to grind through retries; the outer catch in
  // resetFromBlot persists it so resetToBlot/validation know not to treat
  // Dropbox as authoritative until this is resolved (see init.js). Anything
  // else is a transient per-file failure: log it and keep going, but track
  // it so we don't report success at the end (see the DATA LOSS note above).
  const handleUploadFailure = async (e, path) => {
    rethrowIfDurable(e);
    log("Failed to transfer", path);
    failures.push(path);
  };

  let skippedPlaceholders = 0;

  // Uploads a file and stores Dropbox's content_hash of it by the SHA-1 of
  // the bytes sent, so the walk which follows doesn't hash it again
  const uploadAndRecord = (localPath, path) =>
    storage.withLocal(blogID, localPath, async (local) => {
      const { sha1 } = await storage.stat(blogID, localPath, { sha1: true });
      const contentHash = await upload(client, local, join(dropboxRoot, path));
      if (known) known.set(sha1, contentHash);
    });

  const walk = async (dir) => {
    abortIfRequested(signal);

    log("Checking", dir);

    const remoteReading = remoteReaddir(client, join(dropboxRoot, dir), signal);
    const [remoteContents, localContents] = await Promise.all([
      remoteReading,
      localReaddir(blogID, dir, signal, remoteReading, known),
    ]);

    abortIfRequested(signal);

    for (const { name } of remoteContents) {
      abortIfRequested(signal);

      const path = join(dir, name);
      if (keepDropbox) continue;
      if (!localContents.find((localItem) => localItem.name === name)) {
        log("Removing", path);
        try {
          abortIfRequested(signal);
          await client.filesDelete({ path: join(dropboxRoot, path) });
          abortIfRequested(signal);
        } catch (e) {
          rethrowIfDurable(e);
          log("Failed to remove", path, e.message);
        }
      }
    }

    for (const localItem of localContents) {
      abortIfRequested(signal);

      const path = join(dir, localItem.name);
      // Dropbox paths are case-insensitive, so with keepDropbox a file the
      // person renamed only in case (post.txt to Post.txt) is the same file,
      // and uploading Blot's copy would overwrite theirs
      const remoteCounterpart = remoteContents.find((remoteItem) =>
        keepDropbox
          ? remoteItem.name.toLowerCase() === localItem.name.toLowerCase()
          : remoteItem.name === localItem.name
      );

      if (isDotfileOrDotfolder(path)) continue;

      if (localItem.is_directory) {
        abortIfRequested(signal);

        // Counted in the pre-walk — bump even if the folder already exists.
        publishTransferStatus(progress, publish, path);

        if (
          keepDropbox &&
          remoteCounterpart &&
          !remoteCounterpart.is_directory
        ) {
          // Not replaced unattended. The transfer stays incomplete, and
          // Retry transfer runs the setup's full reset.
          log("Not replacing a file on Dropbox with a folder", path);
          failures.push(path);
          continue;
        } else if (remoteCounterpart && !remoteCounterpart.is_directory) {
          log("Removing", path);
          abortIfRequested(signal);
          await client.filesDelete({ path: join(dropboxRoot, path) });
          abortIfRequested(signal);
          log("Creating directory", path);
          abortIfRequested(signal);
          await client.filesCreateFolder({
            path: join(dropboxRoot, path),
            autorename: false,
          });
          abortIfRequested(signal);
        } else if (!remoteCounterpart) {
          log("Creating directory", path);
          abortIfRequested(signal);
          await client.filesCreateFolder({
            path: join(dropboxRoot, path),
            autorename: false,
          });
          abortIfRequested(signal);
        }

        await walk(path);

        abortIfRequested(signal);
      } else {
        const identicalOnRemote =
          remoteCounterpart &&
          remoteCounterpart.content_hash === localItem.content_hash;

        // Counted in the pre-walk — bump even when the file is already identical.
        publishTransferStatus(progress, publish, path);

        // An empty file may be a placeholder Blot wrote for a file it could
        // not download (oversized or unsupported). Its bytes aren't the
        // file's, so it is never uploaded. A file which really is empty is
        // uploaded, unless Dropbox already has a file there with bytes:
        // an empty file never overwrites one.
        if (localSizes.get(path.toLowerCase()) === 0) {
          if (await storage.isPlaceholder(blogID, localItem.path_display)) {
            log("Skipping placeholder", blogID, path);
            skippedPlaceholders += 1;
            continue;
          }

          if (
            remoteCounterpart &&
            !remoteCounterpart.is_directory &&
            remoteCounterpart.size > 0
          ) {
            log("Not overwriting a file on Dropbox with an empty one", path);
            continue;
          }
        }

        if (
          keepDropbox &&
          remoteCounterpart &&
          remoteCounterpart.is_directory
        ) {
          // Not replaced unattended, as for the opposite case above. Left
          // as it is, the walk into Blot afterwards would delete this file
          // to make way for the folder.
          log("Not replacing a folder on Dropbox with a file", path);
          failures.push(path);
        } else if (keepDropbox && remoteCounterpart && !identicalOnRemote) {
          log("Keeping the file on Dropbox, which differs from Blot's", path);
        } else if (remoteCounterpart && !identicalOnRemote) {
          try {
            abortIfRequested(signal);
            await uploadAndRecord(localItem.path_display, path);
            abortIfRequested(signal);
          } catch (e) {
            await handleUploadFailure(e, path);
          }
        } else if (!remoteCounterpart) {
          try {
            abortIfRequested(signal);
            await uploadAndRecord(localItem.path_display, path);
            abortIfRequested(signal);
          } catch (e) {
            await handleUploadFailure(e, path);
          }
        }
      }
    }
  };

  // Only adds to what was stored: a transfer which keeps Dropbox's copies
  // (keepDropbox) doesn't see every file in the end state
  const known = await hashes.load(blogID);
  try {
    await walk("/");
  } finally {
    await known.save({ complete: false });
  }

  abortIfRequested(signal);

  if (skippedPlaceholders > 0) {
    publish(
      "Skipped " +
        skippedPlaceholders +
        " placeholder" +
        (skippedPlaceholders === 1 ? "" : "s") +
        " for files Blot could not download"
    );
  }

  // Don't report success (and don't advance the cursor) if any file failed
  // to transfer. Reporting success here is what makes resetToBlot/hourly
  // validation trust Dropbox as the source of truth and delete local files
  // that were never actually uploaded - see the DATA LOSS note above.
  if (failures.length > 0) {
    const error = new Error(
      "Failed to transfer " +
        failures.length +
        " file(s) to Dropbox: " +
        failures.slice(0, 5).join(", ") +
        (failures.length > 5 ? ", ..." : "")
    );
    error.code = "DROPBOX_TRANSFER_INCOMPLETE";
    throw error;
  }

  // Because we fetch the cursor before making any changes,
  // we will recieve webhook notifications for the files we
  // write and then we'll resync them.

  abortIfRequested(signal);

  // Only this fully-successful path may clear transfer_pending - it's what
  // tells every other automatic sync path (see transferIncomplete() in
  // util/constants.js) that Dropbox now has everything Blot has and can
  // safely be trusted as the source of truth.
  await set(blogID, {
    error_code: 0,
    cursor,
    transfer_pending: false,
  });

  abortIfRequested(signal);

  log("Finished processing folder");

  // reset sync cursor
  // await set(blogID, {cursor: ''});

  // return account;
}

// async function uploadAllFiles(account, folder, signal, dir = "/") {
//   if (signal.aborted) return;
//
//   const items = await fs.readdir(localPath(account.blog.id, dir));
//
//   for (const item of items) {
//     if (signal.aborted) return;
//     const stat = await fs.stat(localPath(account.blog.id, join(dir, item)));
//     if (stat.isDirectory()) {
//       await uploadAllFiles(account, folder, signal, join(dir, item));
//     } else {
//       folder.status("Transferring " + join(dir, item));
//       const source = localPath(account.blog.id, join(dir, item));
//       const destination = join(account.folder, dir, item);
//
//       try {
//         await upload(account.client, source, destination);
//       } catch (err) {
//         const { status, error } = err;
//         if (
//           status === 409 &&
//           error.error_summary.startsWith("path/disallowed_name")
//         ) {
//           continue;
//         } else {
//           console.log("here,", status, error);
//           throw err;
//         }
//       }
//     }
//   }
// }

// remoteContentsPromise is the same folder's listing in Dropbox, for the sizes
// and hashes. known is the transfer's util/hashes.js load(), which
// localContentHash looks each file up in and records new hashes on.
const localReaddir = async (
  blogID,
  dir,
  signal,
  remoteContentsPromise,
  known
) => {
  abortIfRequested(signal);

  const [contents, remoteContents] = await Promise.all([
    storage.listNames(blogID, dir),
    remoteContentsPromise,
  ]);

  abortIfRequested(signal);

  return Promise.all(
    contents.map(async ({ name, isDirectory }) => {
      abortIfRequested(signal);

      const path_display = join(dir, name);
      const remoteItem = remoteContents.find((item) => item.name === name);
      const remoteFile =
        remoteItem && !remoteItem.is_directory ? remoteItem : null;
      const content_hash = isDirectory
        ? undefined
        : await localContentHash(blogID, path_display, {
            size: remoteFile ? remoteFile.size : undefined,
            remoteHash: remoteFile ? remoteFile.content_hash : undefined,
            known,
          });

      abortIfRequested(signal);

      return {
        name,
        path_display,
        is_directory: isDirectory,
        content_hash,
      };
    })
  );
};

const remoteReaddir = async (client, dir, signal) => {
  abortIfRequested(signal);

  let items = [];
  let cursor;
  let has_more;

  //path: Specify the root folder as an empty string rather than as "/".'
  if (dir === "/") dir = "";

  do {
    abortIfRequested(signal);

    const { result } = cursor
      ? await client.filesListFolderContinue({ cursor })
      : await client.filesListFolder({ path: dir });

    abortIfRequested(signal);

    has_more = result.has_more;
    cursor = result.cursor;
    items = items.concat(
      result.entries.map((i) => {
        i.is_directory = i[".tag"] === "folder";
        return i;
      })
    );
  } while (has_more);

  abortIfRequested(signal);

  return items;
};

module.exports = resetFromBlot;
