const debug = require("debug")("blot:clients:dropbox:sync");
const loadClient = require("../util/loadClient");
const Download = require("../util/download");
const _require = require("../util/constants");
const MAX_FILE_SIZE = _require.MAX_FILE_SIZE;
const hasUnsupportedExtension = _require.hasUnsupportedExtension;
const isDotfileOrDotfolder = _require.isDotfileOrDotfolder;
const transferIncomplete = _require.transferIncomplete;
const Database = require("../database");
const statusPath = require("../../util/statusPath");
const persistError = require("../util/persistError");
const cancelled = require("../util/cancelled");
const hashes = require("../util/hashes");
const localDescendants = require("../../util/localDescendants");
const localContentHash = require("../util/localContentHash");
const {
  SOURCES,
  classify,
  dropboxTag,
  keepsErrorAfterDownload,
} = require("../util/classifyError");
const Path = require("path");
const join = Path.join;
const Delta = require("../delta");
const storage = require("../../../storage/folder");
const Sync = require("../../../sync");
const isRedisUnavailableError =
  require("../../../helper/redisUnavailable").isRedisUnavailableError;

// How many files are downloaded from Dropbox at once
const MAX_CONCURRENT_DOWNLOADS = 4;

// Runs functions at most max at a time, starting them in the order they are
// given. limit(fn) resolves, or rejects, with what fn does.
function Limiter(max) {
  let running = 0;
  const queue = [];

  function next() {
    while (running < max && queue.length) {
      const { fn, resolve, reject } = queue.shift();
      running++;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(function () {
          running--;
          next();
        });
    }
  }

  return function limit(fn) {
    return new Promise(function (resolve, reject) {
      queue.push({ fn, resolve, reject });
      next();
    });
  };
}

// Returns publish(fn), which runs the functions it is given one at a time, in
// order, and resolves, or rejects, with what each does. A failure does not
// stop those after it.
function Serial() {
  let chain = Promise.resolve();

  return function publish(fn) {
    const run = chain.then(fn);
    chain = run.catch(function () {});
    return run;
  };
}

// options.stampLastSync (default true) controls whether this sync records
// last_sync. The hourly validation's catch-up sync passes false: last_sync
// is what marks a blog as recently synced by a webhook, so a catch-up must
// leave whatever stamp is there.
module.exports = async function main(blog, options) {
  const stampLastSync = !options || options.stampLastSync !== false;

  debug("Blog:", blog.id, "Attempting to acquire lock on the blog folder.");

  // Redlock options to ensure we acquire a lock eventually...
  // pershaps we should keep track and only issue a second pending sync
  // to prevent an infinite stack of webhooks.
  await Sync(blog.id, function (folder) {
    return sync(blog, folder, stampLastSync);
  });
};

// Resolves when the folder is in sync (or the sync was given up on with the
// error persisted), and rejects with the error the sync fails with.
//
// A disconnect stops it through folder.signal (sync/seize.js): its requests
// are cut off, and it checks the signal before each page of changes, each
// download and the cursor save, so it rejects with the signal's reason and
// writes nothing to the account afterwards.
async function sync(blog, folder, stampLastSync) {
  const { signal } = folder;

  if (stampLastSync) {
    Database.set(blog.id, { last_sync: Date.now() }).catch(
      function (lastSyncErr) {
        folder.log("Error setting pre-sync timestamp", lastSyncErr);
      }
    );
  }

  folder.log("Creating Dropbox client");
  // We need to look up the Dropbox account for this blog
  // to retrieve the access token used to create a new Dropbox
  // client to retrieve changes made to the user's Dropbox.
  const { error, client, account } = await loadClient(blog.id, { signal });

  if (error) {
    if (cancelled(error, signal)) throw error;
    folder.log("Error creating client", error);
    return persistError(blog.id, error, SOURCES.AUTH);
  }

  // The initial transfer to Dropbox hasn't finished (or never started
  // cleanly - e.g. it was interrupted by a deploy). Dropbox doesn't yet
  // have every file Blot has, so running delta/apply here - which
  // deletes any local file with no Dropbox counterpart - would delete
  // exactly the files still waiting to be uploaded. Skip this sync
  // entirely and leave error_code/cursor untouched; the next webhook
  // (or retry of the transfer) will pick things up once it's safe.
  if (transferIncomplete(account)) {
    folder.log(
      "Skipping sync: Dropbox initial transfer has not finished for this blog"
    );
    return;
  }

  folder.log("Constructing methods to sync changes");

  const delta = new Delta(client, account.folder_id, blog.id);
  // Files download concurrently but are written into the folder one at a
  // time (see util/download)
  const apply = Apply(
    client,
    blog.id,
    folder.log,
    folder.status,
    Serial(),
    signal
  );

  let cursor = account.cursor;

  // Delta retrieves changes to the folder on Dropbox for a given
  // blog. It returns a list of changes. It also adds a new property
  // to each change, relative_path. Use change.relative_path
  // as the 'Blot' path, this is the path of the change relative to the
  // blog folder in the user's Dropbox folder.
  folder.status("Fetching changes from Dropbox");

  // How many changes the sync expects to queue in all, once known (0 when
  // not), and how many it has queued
  let expected = 0;
  let queued = 0;
  let counted = false;

  for (;;) {
    let result;

    signal.throwIfAborted();

    try {
      result = await delta(cursor);
    } catch (err) {
      if (cancelled(err, signal)) throw err;
      folder.log("Error fetching changes from Dropbox", err);
      return persistError(blog.id, err, SOURCES.DELTA);
    }

    folder.log(`Fetched ${result.entries.length} changes from Dropbox`);

    // A big change comes in pages, so the progress bar can only show "x of y"
    // if the rest are counted first. Only the first page of a sync is asked
    // about: the real loop below still fetches every page itself, from its
    // own cursors, and nothing here is stored. A failure only means there is
    // no total.
    if (!counted && result.has_more && typeof delta.count === "function") {
      counted = true;

      try {
        const more = await delta.count(
          result.cursor,
          result.path_display,
          signal
        );
        // Pages queued before the count (a sync which polls again after a
        // first page with no more) are part of the total too
        expected = queued + result.entries.length + more;
        await folder.expect(expected);
      } catch (err) {
        if (cancelled(err, signal)) throw err;
        expected = 0;
        folder.log("Could not count the changes on Dropbox", err);
      }
    }

    // A change which fits in one page needs no count: the page is the total
    if (
      !expected &&
      !counted &&
      !result.has_more &&
      queued + result.entries.length > 0
    ) {
      expected = queued + result.entries.length;
      await folder.expect(expected);
    }

    // Changes which arrive later, and the deletes added for a case-only
    // rename, make a page larger than counted: the bar must not pass its
    // total
    if (expected && queued + result.entries.length > expected) {
      expected = queued + result.entries.length;
      await folder.expect(expected);
    }

    // Now we attempt to apply the changes which occured in the
    // user's folder on Dropbox to the blog folder on Blot's server.
    // This means removing deleted items and making any new directories, in
    // order, and then starting the downloads of new or changed files. The
    // downloads carry on while the changes are reported below, each as soon as
    // its own file is there.
    let batch;

    try {
      batch = await apply(result.entries);
    } catch (err) {
      if (cancelled(err, signal)) throw err;
      console.log("Blog", blog.id, "Dropbox Error:", err);
      return persistError(blog.id, err, SOURCES.APPLY);
    }

    // A removed folder's contents are queued after it (see apply), which
    // makes the page larger than counted
    if (expected && batch.descendantCount) {
      expected += batch.descendantCount;
      await folder.expect(expected);
    }

    // We have applied this batch of changes to the blog folder on disk. Now
    // we queue each changed path to be built (sync/buildQueue.js), in the
    // order of the changes, once its download has finished. The builds run
    // afterwards: a slice at the end of this sync, the rest by the build
    // queue's alarm, so the cursor below no longer waits for them.
    // Before this returns or throws, every download started above has
    // finished, so nothing writes into the folder after the lock is released
    try {
      for (const item of result.entries) {
        debug("Queueing on Blot:", item.relative_path);

        // The items's relative path is computed by delta, based on the
        // current path to the blog's folder in the user's Dropbox.
        // The relative path is also lowercase. This is because Dropbox
        // is case-insensitive but the file system for Blot's server is not.
        // We therefore pass the name of the file, which has its case preserved
        // to update, so things like automatic title generation based on the
        // file can be computed nicely, along with the display path, which also
        // has case-preserved, for things like extracting tags from tag folders.
        // Use resolved_relative_path if available (set by determinePathOnDisk),
        // otherwise fall back to relative_path
        const download = batch.downloads.get(item);

        if (download) {
          try {
            await download;
          } catch (err) {
            if (cancelled(err, signal)) throw err;
            // Revoked access fails every remaining file and must not advance
            // the cursor past changes we never downloaded.
            console.log("Blog", blog.id, "Dropbox Error:", err);
            return persistError(blog.id, err, SOURCES.APPLY);
          }
        }

        // resolved_relative_path is set by the download, so it is read after it
        const pathToQueue = item.resolved_relative_path || item.relative_path;
        folder.log(pathToQueue, "Queueing path to build");

        try {
          // A file's server_modified is when Dropbox stored this version,
          // so the sync can log how long it took to go live
          await folder.queue(pathToQueue, {
            modified: item.server_modified,
            since: "dropbox-server-modified",
          });
          queued++;

          // Dropbox reports a removed or moved folder as one deleted entry,
          // without the files inside, and update() on the folder's path
          // drops only the entry at that path. So each path that was inside
          // it is queued too, to drop its entry, as the walk does
          // (reset-to-blot.js)
          for (const path of batch.descendants.get(item) || []) {
            await folder.queue(path);
            queued++;
          }
        } catch (err) {
          // A disconnect: the sync stops
          if (cancelled(err, signal)) throw err;

          // Redis cannot take writes (a host cutover, an outage), so this
          // change is not queued. Stop here. The cursor below is not saved,
          // so the next sync (a webhook, or the hourly catch-up) fetches the
          // same changes again and applies them: the files already on disk
          // hash-match and are not downloaded again.
          if (isRedisUnavailableError(err)) {
            folder.log(
              "Redis unavailable, leaving cursor so changes are fetched again",
              err
            );
          }

          throw err;
        }
      }
    } finally {
      batch.abort();
      await batch.settled();
    }

    // Every change in this batch is now on disk and in the build queue, so
    // it is safe to move the cursor on: the queue keeps what still needs
    // building across a deploy. Saving it any earlier would mean a change
    // never queued is never fetched again. Future webhooks will invoke calls
    // to delta which return changes made after this point in time.
    if (!keepsErrorAfterDownload(account)) {
      account.error_code = 0;
      account.error_source = "";
      account.error_since = 0;
    }
    if (stampLastSync) account.last_sync = Date.now();
    else delete account.last_sync;
    account.cursor = result.cursor;
    // we store account folder for use on the dashboard
    if (result.path_display) account.folder = result.path_display;

    // Not once a disconnect has dropped the account, which this would bring
    // back
    signal.throwIfAborted();

    debug("Storing latest cursor and folder information...", account);

    await Database.set(blog.id, account);

    cursor = result.cursor;

    // If Dropbox says there are more changes
    // we get them before returning the callback.
    // This is important because a rename could
    // be split across two pages of file events.
    if (result.has_more) {
      folder.log("There are more changes to fetch on Dropbox");
      continue;
    }

    // If a webhook arrived during this long sync...
    if (result.entries && result.entries.length) {
      folder.log("Checking in case there are new changes to fetch");
      continue;
    }

    // An empty answer ends the sync. We don't wait and poll again: a
    // webhook that arrives while we hold the folder lock is queued as a
    // follow-up by followUpSync and runs once the lock is released, so
    // nothing is lost by returning now.
    folder.log("Folder in sync with Dropbox");
    return;
  }
}

// apply(changes) removes the deleted items and makes the folders, in order,
// then starts downloading the files, MAX_CONCURRENT_DOWNLOADS at a time in the
// order given, and resolves without waiting for them to finish to
// { downloads, descendants, descendantCount, abort, settled }: downloads maps
// each file's change to a promise for its download, which rejects only with
// an error that must stop the sync; descendants maps each removed folder's
// change to the blog paths that were inside it, descendantCount says how many
// there were in all; abort stops downloads which have not started; settled()
// resolves once every download has finished.
// signal (the sync's folder.signal) stops each download that hasn't started,
// and gives up those in flight (util/download.js).
function Apply(client, blogID, log, status, publish, signal) {
  // The blog's stored content hashes, read once a change needs them: most
  // changes have another size than Blot's copy, which rules them out first
  let loading;
  const known = () => loading || (loading = hashes.load(blogID));

  return async function apply(changes) {
    debug("Retrieved changes", changes);

    const deleted = changes
      .filter(function (item) {
        return item[".tag"] === "deleted";
      })
      .filter(function (item) {
        return !isDotfileOrDotfolder(item.relative_path);
      });

    const folders = changes
      .filter(function (item) {
        return item[".tag"] === "folder";
      })
      .filter(function (item) {
        return !isDotfileOrDotfolder(item.relative_path);
      });

    const files = changes
      .filter(function (item) {
        return item[".tag"] === "file";
      })
      .filter(function (item) {
        return !isDotfileOrDotfolder(item.relative_path);
      });

    // The blog paths of what was inside each removed folder, by its change
    const descendants = new Map();
    let descendantCount = 0;

    async function remove(item) {
      await determinePathOnDisk(blogID, item);

      log(item.resolved_relative_path, "Removing from folder");
      status("Removing " + shown(item));

      // Before the removal, while there is something left to walk. A file
      // has none. A walk that fails leaves the entries inside to the hourly
      // walk and Fix(), as before, and must not stop the removal.
      try {
        const inside = await localDescendants(
          blogID,
          "/" + item.resolved_relative_path
        );
        if (inside.length) {
          descendants.set(item, inside);
          descendantCount += inside.length;
        }
      } catch (err) {
        log(item.resolved_relative_path, "Error listing folder contents", err);
      }

      try {
        await storage.remove(blogID, item.resolved_relative_path);
        log(item.resolved_relative_path, "Removed from folder successfully");
      } catch (err) {
        log(item.resolved_relative_path, "Error removing from folder", err);
        status("Couldn't remove " + shown(item));

        // ENOTDIR happens if you try to remove a non-existent file
        // inside a non-existent folder whose name happens to be the same
        // as an existent file. For example, create a file 'hello.txt' then
        // try to remove hello.txt/bar.txt, you will get this error.
        // Since we don't care, we suppress it. ENAMETOOLONG we should
        // probably handle somehow. Without suppressing it we end up being
        // unable to sync blogs with a single file that has a long name.
        // Swallow errors generally so we can proceed to next file
        // we might want to mark an error somehow
      }
    }

    async function mkdir(item) {
      await determinePathOnDisk(blogID, item);

      log(item.resolved_relative_path, "Making directory in folder");
      status("Creating folder " + shown(item));

      try {
        await storage.mkdir(blogID, item.resolved_relative_path);
        log(
          item.resolved_relative_path,
          "Made directory in folder successfully"
        );
      } catch (err) {
        // we have run into an EEXIST error here when a file exists
        // where a new folder needs to be. I decided against
        // just removing the file and replacing it with a folder
        // since this would reflect something badly out of sync with
        // dropbox (they would send the deletion before the creation?)
        // How could a file named for a folder have gotten here? could
        // blot have done it or is it just the user?
        log(
          item.resolved_relative_path,
          "Error making directory in folder",
          err
        );
        status("Couldn't create folder " + shown(item));

        // Swallow errors generally so we can proceed to next file
        // we might want to mark an error somehow
      }
    }

    // Item.path_display is the full path to the item
    // in the user's Dropbox. Don't confuse it with the
    // relative path to an item, since the root of the
    // Dropbox folder might not be the root of the blog.
    async function download(item) {
      if (signal) signal.throwIfAborted();

      await determinePathOnDisk(blogID, item);

      const pathForUnsupportedCheck =
        item.path_display || item.resolved_relative_path || "";

      if (hasUnsupportedExtension(pathForUnsupportedCheck)) {
        const unsupportedMessage =
          "Skipping download because file extension is unsupported";
        log(item.resolved_relative_path, unsupportedMessage);
        status("Skipping " + shown(item) + " (not supported)");

        try {
          await publish(() =>
            storage.writePlaceholder(blogID, item.resolved_relative_path, {
              code: "SYNC_UNSUPPORTED",
              kind: Path.extname(pathForUnsupportedCheck).toLowerCase(),
            })
          );
        } catch (err) {
          log(
            item.resolved_relative_path,
            "Error creating placeholder for unsupported file",
            err
          );
          status("Couldn't create placeholder " + shown(item));
        }

        return;
      }

      if (typeof item.size === "number" && item.size > MAX_FILE_SIZE) {
        const message =
          "Skipping download because file exceeds size limit (" +
          item.size +
          " > " +
          MAX_FILE_SIZE +
          ")";
        log(item.resolved_relative_path, message);
        status("Skipping " + shown(item) + " (too large)");

        // A file we uploaded ourselves (upload sessions allow >100MB) comes
        // back as a change: leave the real local copy alone if it matches.
        const localHash = await contentHash(
          blogID,
          item.resolved_relative_path,
          item.size,
          item.content_hash,
          known
        );

        if (item.content_hash && localHash && localHash === item.content_hash) {
          log(
            item.resolved_relative_path,
            "Oversized file already matches local copy"
          );
          return;
        }

        try {
          await publish(() =>
            storage.writePlaceholder(blogID, item.resolved_relative_path, {
              code: "SYNC_TOO_LARGE",
              size: item.size,
              limit: MAX_FILE_SIZE,
            })
          );
        } catch (err) {
          log(
            item.resolved_relative_path,
            "Error creating placeholder for oversized file",
            err
          );
          status("Couldn't create placeholder " + shown(item));
        }

        return;
      }

      status("Downloading " + shown(item));

      log(item.resolved_relative_path, "Hashing any existing file contents");

      const content_hash = await contentHash(
        blogID,
        item.resolved_relative_path,
        item.size,
        item.content_hash,
        known
      );

      if (
        item.content_hash &&
        content_hash &&
        item.content_hash === content_hash
      ) {
        log(item.resolved_relative_path, "Hash matches, don't download");
        return;
      }

      log(
        item.resolved_relative_path,
        "Hash does not match, downloading from Dropbox"
      );

      let err = null;

      try {
        await Download(
          client,
          item.path_display,
          blogID,
          item.resolved_relative_path,
          // The delta entry already has what download would look up
          {
            metadata: { path_display: item.path_display, size: item.size },
            publish,
            signal,
          }
        );
      } catch (downloadError) {
        err = downloadError;
      }

      if (err && cancelled(err, signal)) throw err;

      if (err) {
        log(item.resolved_relative_path, "Error downloading from dropbox", err);
        status("Couldn't download " + shown(item));
      } else {
        log(item.resolved_relative_path, "Downloaded to folder successfully");
      }

      // Seen in production: a Dropbox account stuck generating
      // ever-longer "(Conflict met exemplaar van ...)" copies of the
      // same file until the name exceeded the filesystem's max name
      // length. We can't write a placeholder here the way we do for
      // unsupported/oversized files above, because
      // item.resolved_relative_path is itself the too-long path – any write to it fails the same
      // way the download did. This only changes the log/status line;
      // the file is still never written, so its hash still never
      // matches and every subsequent webhook/hourly walk still calls
      // download() again. download() now checks the path length
      // before contacting Dropbox (see util/download.js), so at
      // least this no longer burns 6 retries or fetches the file
      // over the network first.
      if (err && err.code === "ENAMETOOLONG") {
        log(
          item.resolved_relative_path,
          "Skipping download because destination path exceeds the storage path limit"
        );
        status("Skipping " + shown(item) + " (name too long)");
        return;
      }

      // Dropbox refuses a file it has flagged as restricted content (test
      // with tests/files/will_flag_restricted_content.png) or no longer has.
      // Skip it, and say so: it never reaches the blog.
      if (
        err &&
        /^path\/(restricted_content|not_found)\b/.test(dropboxTag(err))
      ) {
        log(
          item.resolved_relative_path,
          "Dropbox refused to download this file for blog",
          blogID + ":",
          dropboxTag(err)
        );
        status("Skipping " + shown(item) + " (refused by Dropbox)");
        return;
      }

      // Revoked access will fail every remaining file and must not
      // advance the cursor past changes we never downloaded.
      if (err && classify(err, SOURCES.APPLY).persist) throw err;

      // Swallow errors generally so we can proceed to next file
      // we might want to mark an error somehow
    }

    debug("Deleted:", deleted);
    debug("Folders:", folders);
    debug("Files:", files);

    for (const item of deleted) await remove(item);
    for (const item of folders) await mkdir(item);

    let aborted = false;
    const limit = Limiter(MAX_CONCURRENT_DOWNLOADS);
    const downloads = new Map();

    for (const item of files) {
      const started = limit(function () {
        if (!aborted) return download(item);
      });
      // The sync reads the outcome when it reaches the item, which may be
      // after this has rejected
      started.catch(function () {});
      downloads.set(item, started);
    }

    return {
      downloads,
      descendants,
      descendantCount,
      abort: function () {
        aborted = true;
      },
      settled: function () {
        return Promise.allSettled(downloads.values());
      },
    };
  };
}

// The hash of the file in the folder, in the form of Dropbox's content_hash,
// or undefined if it can't be read: either way the file is downloaded. See
// util/localContentHash.js. known loads the blog's stored hashes, once a
// sync needs them; a hash worked out here is appended to them.
function contentHash(blogID, path, size, remoteHash, known) {
  return localContentHash(blogID, path, {
    size,
    remoteHash,
    known,
    append: true,
  });
}

// The item's path for a status message (clients/util/statusPath)
function shown(item) {
  return statusPath(item.resolved_relative_path);
}

// Sets item.resolved_relative_path to the item's path in the blog's folder,
// spelled with the case of the folders already there: Dropbox is
// case-insensitive but the folder is not.
async function determinePathOnDisk(blogID, item) {
  const normalizedRelativePath = (item.relative_path || "").replace(/^\/+/, "");
  if (normalizedRelativePath !== item.relative_path) {
    item.relative_path = normalizedRelativePath;
  }

  const parentDir = Path.dirname(item.relative_path);
  const filename = Path.basename(item.relative_path);

  let resolvedParent;

  try {
    resolvedParent = await storage.resolveCaseInsensitive(blogID, parentDir);
  } catch (err) {
    // We don't want to fail the download just because
    // we couldn't resolve the case sensitive path – just log it and proceed.
    console.log("[determinePathOnDisk] ERROR from caseSensitivePath", {
      relative_path: item.relative_path,
      parentDir,
      error: err.message || err,
      stack: err.stack,
    });
    item.resolved_relative_path = item.relative_path;
    return; // resolvedParent will be undefined, fallback logic will handle it
  }

  // Use resolved parent directory if available and not root
  // parentDir === '.' means the file is at the root level
  // resolveCaseInsensitive returns a path with a leading slash, which we remove
  let resolvedRelativePath = item.relative_path;

  if (parentDir !== "." && resolvedParent) {
    const resolvedRelativeParent = resolvedParent.replace(/^\/+/, "");

    // The blog's root resolves to an empty string: fall back to item.relative_path
    if (resolvedRelativeParent) {
      resolvedRelativePath = join(resolvedRelativeParent, filename);
    }
  }

  item.resolved_relative_path = resolvedRelativePath;
}
