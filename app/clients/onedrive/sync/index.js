const crypto = require("crypto");
const fs = require("fs-extra");
const { join } = require("path");
const { randomUUID: uuid } = require("crypto");
const clfdate = require("../../../helper/clfdate");
const tempDir = require("../../../helper/tempDir");
const storage = require("../../../storage/folder");
const Sync = require("../../../sync");
const statusPath = require("../../util/statusPath");
const localDescendants = require("../../util/localDescendants");
const modifiedSince = require("../../util/modifiedSince");
const { createProgress } = require("../../util/resyncProgress");
const hashes = require("../../util/remoteHashes")("onedrive");
const quickXorHash = require("../util/quickXorHash");
const { QuickXorHash } = quickXorHash;
const {
  MAX_FILE_SIZE,
  MAX_CONCURRENT_DOWNLOADS,
} = require("../util/constants");
const {
  SOURCES,
  classify,
  isRetryable,
  keepsErrorAfterDownload,
} = require("../util/classifyError");
const persistError = require("../util/persistError");
const validName = require("../util/validName");
const items = require("../items");
const resolve = require("./resolve");
const retry = require("./retry");

// Required when used: ../database and ../util/graph load models which can
// load this module first
const database = () => require("../database");
const Graph = (...args) => require("../util/graph")(...args);

// A download that sends nothing for this long is given up on
const STALL_MS = 60 * 1000;

// How many times a download is tried before the file is reported as failed
const DOWNLOAD_ATTEMPTS = 2;

// A blog's folder is in the storage bucket, where a file is the object
// {blogID}/folder/{path} and S3 refuses a key over 1024 bytes (as in
// clients/dropbox/util/constants.js). The margin covers the prefix.
const MAX_KEY_BYTES = 1024 - 64;
const exceedsStorageLimits = (path) =>
  Buffer.byteLength(path, "utf8") > MAX_KEY_BYTES;

function noop() {}

// Whether err is how a sync stops once its lock's signal has aborted (a
// disconnect, sync/seize.js)
function cancelled(err, signal) {
  if (signal && signal.aborted) return true;
  return !!err && (err.code === "ECANCELED" || err.name === "AbortError");
}

function within(path, dir) {
  return path === dir || path.startsWith(dir + "/");
}

function depth(path) {
  return path.split("/").length;
}

function shallowestFirst(a, b) {
  return depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0);
}

// What clients/util/remoteHashes stores for a quickXorHash. It keeps only
// the first 12 bytes of a remote hash, and quickXorHash spreads an edit
// across all 20 rather than mixing them, so two files can share a prefix.
// Storing a SHA-1 of the whole quickXorHash makes any prefix of it safe.
function hexOf(hash) {
  return crypto
    .createHash("sha1")
    .update(String(hash || ""))
    .digest("hex");
}

// Runs functions at most max at a time, in the order given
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

// Runs the functions it is given one at a time, in order. Downloads run
// concurrently, but their writes into the folder go through this, as in
// clients/dropbox/sync/index.js: concurrent writes race in File.setMany.
function Serial() {
  let chain = Promise.resolve();

  return function publish(fn) {
    const run = chain.then(fn);
    chain = run.catch(noop);
    return run;
  };
}

function emptySummary() {
  return {
    downloaded: 0,
    removed: 0,
    moved: 0,
    createdDirs: 0,
    skipped: 0,
    failed: 0,
    firstError: null,
    modifiedDuringWalk: 0,
    changedDuringWalk: 0,
  };
}

// Pages through the folder's delta from link, or from the folder's first
// delta (a full enumeration) without one. Resolves to { items, deltaLink,
// full }: every item in every page, in order, and whether this was a full
// enumeration. A 410 (the link expired) starts again from the folder's first
// delta rather than from the Location Graph gives: only a listing of
// everything may be compared with Blot's folder, which removes whatever the
// listing lacks.
async function enumerate(graph, folderID, link, signal) {
  const base = "/me/drive/items/" + encodeURIComponent(folderID) + "/delta";
  let full = !link;
  let next = link || base;
  let collected = [];
  let restarts = 0;

  for (;;) {
    if (signal) signal.throwIfAborted();

    let page;

    try {
      page = await graph.request("GET", next);
    } catch (err) {
      if (err && err.status === 410 && restarts < 2 && !cancelled(err)) {
        restarts++;
        collected = [];
        full = true;
        next = base;
        continue;
      }
      throw err;
    }

    collected = collected.concat((page && page.value) || []);

    if (page && page["@odata.nextLink"]) {
      next = page["@odata.nextLink"];
      continue;
    }

    if (!page || !page["@odata.deltaLink"]) {
      throw new Error("OneDrive's delta ended without a delta link");
    }

    return { items: collected, deltaLink: page["@odata.deltaLink"], full };
  }
}

// Blot's folder as a listing like resolve.listing's, without IDs or hashes:
// the old listing of a full enumeration
async function localListing(blogID, signal) {
  const result = new Map();

  async function visit(dir) {
    if (signal) signal.throwIfAborted();

    let entries;

    try {
      entries = await storage.listAll(blogID, dir);
    } catch (err) {
      if (err && err.code === "ENOENT") return;
      throw err;
    }

    for (const entry of entries) {
      const path = (dir === "/" ? "" : dir) + "/" + entry.name;
      result.set(path, {
        id: null,
        dir: !!entry.isDirectory,
        hash: null,
        size: entry.isDirectory ? 0 : entry.size,
        placeholder: !!entry.placeholder,
      });
      if (entry.isDirectory) await visit(path);
    }
  }

  await visit("/");
  return result;
}

// Whether the file in Blot's folder at path has the bytes entry describes.
// Sizes are compared first; then the quickXorHash stored for the file's
// SHA-1 (clients/util/remoteHashes), and only when there is none is the file
// read and hashed. known() resolves to the run's loaded hashes.
async function localMatches(blogID, path, entry, known) {
  if (!entry.hash) return false;

  try {
    const stat = await storage.stat(blogID, path);
    if (stat.isDirectory || stat.placeholder) return false;
    if (typeof entry.size === "number" && stat.size !== entry.size)
      return false;

    const remote = hexOf(entry.hash);
    const { sha1 } = await storage.stat(blogID, path, { sha1: true });
    const loaded = await known();
    const prefix = sha1 ? loaded.get(sha1) : undefined;

    if (prefix !== undefined) return remote.startsWith(prefix);

    const local = await storage.withLocal(blogID, path, (localPath) =>
      quickXorHash.ofFile(localPath)
    );

    if (sha1) loaded.set(sha1, hexOf(local));
    return local === entry.hash;
  } catch (err) {
    return false;
  }
}

// Downloads the item into a temporary file, checking its quickXorHash
// against the one Graph listed. Resolves to { tmp, sha1, hash }; the caller
// removes tmp. A mismatch rejects: the file changed since it was listed, or
// the transfer was damaged, and either way the bytes are not written.
async function fetchFile(graph, entry, signal) {
  await fs.ensureDir(tempDir());

  const tmp = join(tempDir(), "onedrive-download-" + uuid());
  const quick = new QuickXorHash();
  const sha1 = crypto.createHash("sha1");
  let stream = null;
  let timer = null;

  const stop = (err) => {
    if (!stream) return;
    if (typeof stream.destroy === "function") stream.destroy(err);
    else if (typeof stream.cancel === "function") stream.cancel(err);
  };

  const resetStall = () => {
    clearTimeout(timer);
    timer = setTimeout(function () {
      const err = new Error("OneDrive download stalled");
      err.code = "ETIMEDOUT";
      stop(err);
    }, STALL_MS);
  };

  try {
    stream = await graph.download(entry.id);
    const handle = await fs.promises.open(tmp, "w");

    try {
      resetStall();
      for await (const chunk of stream) {
        resetStall();
        if (signal) signal.throwIfAborted();
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        quick.update(buffer);
        sha1.update(buffer);
        await handle.write(buffer);
      }
    } finally {
      clearTimeout(timer);
      await handle.close();
    }

    const hash = quick.digest();

    if (entry.hash && hash !== entry.hash) {
      const err = new Error("Downloaded bytes don't match OneDrive's hash");
      err.code = "ONEDRIVE_HASH_MISMATCH";
      throw err;
    }

    return { tmp, sha1: sha1.digest("hex"), hash };
  } catch (err) {
    clearTimeout(timer);
    stop();
    await fs.remove(tmp).catch(noop);
    throw err;
  }
}

// An error which stops a full comparison before it removes anything. It
// isn't stored on the account: the next sync tries again.
function refuse(message) {
  const err = new Error(message);
  err.code = "ONEDRIVE_LISTING_REFUSED";
  err.source = SOURCES.DELTA;
  return err;
}

// One pass: fetch the delta, apply it to the item map, diff the listings and
// make Blot's folder match. Resolves to a summary. Rejects, with err.source
// set to a classifyError SOURCE, if OneDrive can't be read or a download
// fails in a way the person must fix; the item map and delta link are then
// left as they were.
//
// A path that fails (the summary's failed) doesn't hold back the rest: the
// item map and delta link are saved for everything else, the failed item
// keeps its old entry in the map, and its ID goes in ./retry.js, so the next
// sync fetches it by ID and tries again (until retry.MAX_ATTEMPTS, after
// which the daily full resync is left to put it right).
//
// ctx:
//   graph, account   from util/graph and database.get
//   signal           the lock's signal
//   status(text)     publishes a status line
//   log(...)         logs
//   mark(path, modified)  hands a changed path on: folder.queue in a sync,
//                    update in a resync
//   expect(n)        optional, the number of paths a sync expects to queue
//   full             compare with Blot's folder rather than the item map
//   keepLocal        never remove from Blot's folder (after a transfer)
//   counted          statuses as "(n/total) Verb /path" (a resync's walk)
//   startedAt        a resync's start, for modifiedDuringWalk
//   stampLastSync    record last_sync (default true)
async function run(blogID, ctx) {
  const { graph, account, signal } = ctx;
  const folderID = account.folder_id;
  const log = ctx.log || noop;
  const summary = emptySummary();

  let delta;

  try {
    delta = await enumerate(
      graph,
      folderID,
      ctx.full ? null : account.delta_link,
      signal
    );
  } catch (err) {
    if (!cancelled(err, signal)) err.source = err.source || SOURCES.DELTA;
    throw err;
  }

  const full = !!(ctx.full || delta.full);
  const stored = full ? new Map() : await items.load(blogID);
  const pending = await retry.load(blogID);
  let deltaItems = delta.items;

  // Items an earlier sync couldn't apply, as they are now. A full listing
  // has them already.
  if (!full) {
    for (const id of pending.keys()) {
      if (signal) signal.throwIfAborted();
      try {
        deltaItems = deltaItems.concat(
          await graph.request(
            "GET",
            "/me/drive/items/" + encodeURIComponent(id)
          )
        );
      } catch (err) {
        if (cancelled(err, signal)) throw err;
        if (err && err.status === 404)
          deltaItems = deltaItems.concat({ id, deleted: {} });
        else log("Couldn't fetch item", id, "to retry it", err);
      }
    }
  }

  let applied = resolve.applyDelta(stored, deltaItems, folderID);

  // A folder moved in from outside the site's folder arrives alone, without
  // what is inside it, so a new folder with nothing known inside it is
  // listed in full
  if (!full) {
    const storedKeys = new Set([...stored.keys()].map(resolve.keyOf));
    const parents = new Set(
      [...applied.items.values()].map((entry) => resolve.keyOf(entry.p))
    );
    const arrivals = [...resolve.listing(applied.items, folderID).values()]
      .filter(
        (entry) =>
          entry.dir &&
          !storedKeys.has(resolve.keyOf(entry.id)) &&
          !parents.has(resolve.keyOf(entry.id))
      )
      .map((entry) => entry.id);

    for (const id of arrivals) {
      try {
        const inside = await enumerate(graph, id, null, signal);
        deltaItems = deltaItems.concat(inside.items);
      } catch (err) {
        if (cancelled(err, signal)) throw err;
        // Gone again since the delta: the next delta says so
        if (err && err.status === 404) continue;
        err.source = err.source || SOURCES.DELTA;
        throw err;
      }
    }

    if (arrivals.length)
      applied = resolve.applyDelta(stored, deltaItems, folderID);
  }

  if (applied.rootDeleted) {
    const err = new Error("The site's folder was deleted from OneDrive");
    err.status = 404;
    err.code = "itemNotFound";
    err.source = SOURCES.DELTA;
    throw err;
  }

  // A full comparison removes whatever OneDrive's listing lacks, so the
  // listing must be the site's folder: Graph lists the folder itself first
  if (full && !ctx.keepLocal && !applied.rootSeen) {
    throw refuse(
      "OneDrive's listing didn't include the site's folder, so nothing was changed"
    );
  }

  // When each item was last modified, for the build's lag log
  const modified = new Map();
  for (const item of deltaItems) {
    if (item && item.id && item.lastModifiedDateTime)
      modified.set(item.id, item.lastModifiedDateTime);
  }

  const newListing = resolve.listing(applied.items, folderID);
  const oldListing = full
    ? await localListing(blogID, signal)
    : resolve.listing(stored, folderID);
  if (full && !ctx.keepLocal) {
    const hasFiles = (listed) =>
      [...listed.values()].some((entry) => !entry.dir);
    if (!hasFiles(newListing) && hasFiles(oldListing)) {
      throw refuse(
        "OneDrive's listing of the site's folder has no files, so nothing was removed from Blot's folder"
      );
    }
  }

  const plan = resolve.diff(oldListing, newListing);

  if (ctx.keepLocal) {
    plan.removes = [];
    plan.cleanup = [];
  } else if (full) {
    // A name OneDrive refuses can't be there, so its absence there means
    // nothing: keep it in Blot's folder
    const refused = (path) => !validName(path);
    plan.removes = resolve.spare(plan.removes, oldListing, refused);
    plan.cleanup = resolve.spare(plan.cleanup, oldListing, refused);
  }

  log(
    `Delta listed ${delta.items.length} items: ${plan.removes.length} to remove, ${plan.moves.length} to move, ${plan.mkdirs.length} folders, ${plan.downloads.length} files to check`
  );

  const progress = ctx.counted
    ? createProgress(
        plan.removes.length +
          plan.cleanup.length +
          plan.moves.length +
          plan.downloads.length,
        ctx.status
      )
    : null;

  // A status for one path, counted in a resync
  const tick = (verb, path, reason) => {
    if (progress) return progress.publish(verb, path, false, 1, reason);
    ctx.status(`${verb} ${statusPath(path)}${reason ? ` (${reason})` : ""}`);
  };
  const note = (text) => (progress ? progress.note(text) : ctx.status(text));

  // The IDs of items which failed, to retry
  const failedIDs = new Set();

  const fail = (verb, path, err, id) => {
    summary.failed++;
    if (id) failedIDs.add(id);
    if (!summary.firstError)
      summary.firstError = path + ": " + (err && err.message);
    log(path, "Couldn't " + verb, err);
    note(`Couldn't ${verb} ${statusPath(path)}`);
  };

  const mark = async (path, when) => {
    if (signal) signal.throwIfAborted();
    await ctx.mark(path, when);
  };

  // The run's stored hashes, loaded once something needs them
  let loading = null;
  const known = () => loading || (loading = hashes.load(blogID));

  if (!full && ctx.expect) {
    const expected =
      plan.removes.length +
      plan.cleanup.length +
      plan.moves.length * 2 +
      plan.mkdirs.length +
      plan.downloads.length;
    if (expected) await ctx.expect(expected);
  }

  const remove = async (path, id) => {
    if (signal) signal.throwIfAborted();
    let descendants;
    try {
      descendants = await localDescendants(blogID, path);
      if (progress) progress.publish("Removing", path);
      else note("Removing " + statusPath(path));
      await storage.remove(blogID, path);
    } catch (err) {
      if (cancelled(err, signal)) throw err;
      return fail("remove", path, err, id);
    }
    summary.removed++;
    await mark(path);
    for (const descendant of descendants) await mark(descendant);
  };

  for (const path of plan.removes) {
    const old = oldListing.get(path);
    await remove(path, old && old.id);
  }

  // Where a move can't be made, the item is downloaded afresh at its new
  // path, and whatever is left at the old one goes
  const extraMkdirs = [];
  const extraDownloads = [];

  for (const move of plan.moves) {
    if (signal) signal.throwIfAborted();
    let descendants;

    try {
      descendants = await localDescendants(blogID, move.from);
      note(`Moving ${statusPath(move.from)} -> ${statusPath(move.to)}`);
      await storage.move(blogID, move.from, move.to);
    } catch (err) {
      if (cancelled(err, signal)) throw err;
      log("Couldn't move", move.from, "to", move.to, err);

      if (
        !newListing.has(move.from) &&
        (await storage.exists(blogID, move.from).catch(() => false))
      ) {
        await remove(move.from);
      }

      for (const [path, entry] of newListing) {
        if (!within(path, move.to)) continue;
        if (entry.dir) extraMkdirs.push(path);
        else extraDownloads.push(path);
      }
      continue;
    }

    summary.moved++;
    await mark(move.from);
    for (const path of descendants) await mark(path);
    await mark(move.to);
    for (const path of descendants)
      await mark(move.to + path.slice(move.from.length));
  }

  for (const path of plan.cleanup) await remove(path);

  const mkdirs = [...new Set(plan.mkdirs.concat(extraMkdirs))].sort(
    shallowestFirst
  );
  const downloads = [...new Set(plan.downloads.concat(extraDownloads))].sort(
    shallowestFirst
  );

  for (const path of mkdirs) {
    if (signal) signal.throwIfAborted();

    if (exceedsStorageLimits(path)) {
      summary.skipped++;
      note(`Skipping ${statusPath(path)} (name too long)`);
      continue;
    }

    try {
      if (await storage.exists(blogID, path)) continue;
      note("Creating folder " + statusPath(path));
      await storage.mkdir(blogID, path);
    } catch (err) {
      if (cancelled(err, signal)) throw err;
      fail("create folder", path, err, newListing.get(path).id);
      continue;
    }

    summary.createdDirs++;
    await mark(path);
  }

  const publish = Serial();

  // Resolves to whether the file in Blot's folder changed. Rejects only
  // with an error which must stop the run.
  const download = async (path) => {
    if (signal) signal.throwIfAborted();

    const entry = newListing.get(path);

    if (exceedsStorageLimits(path)) {
      summary.skipped++;
      tick("Skipping", path, "name too long");
      return false;
    }

    if (typeof entry.size === "number" && entry.size > MAX_FILE_SIZE) {
      if (await localMatches(blogID, path, entry, known)) return false;

      const already = await storage.isPlaceholder(blogID, path).catch(noop);
      summary.skipped++;
      tick("Skipping", path, "too large");
      if (already) return false;

      try {
        await publish(() =>
          storage.writePlaceholder(blogID, path, {
            code: "SYNC_TOO_LARGE",
            size: entry.size,
            limit: MAX_FILE_SIZE,
          })
        );
      } catch (err) {
        if (cancelled(err, signal)) throw err;
        fail("create placeholder", path, err, entry.id);
        return false;
      }
      return true;
    }

    if (await localMatches(blogID, path, entry, known)) {
      if (progress) progress.publishThrottled("Syncing", path);
      return false;
    }

    tick("Downloading", path);

    let lastError = null;

    for (let attempt = 0; attempt < DOWNLOAD_ATTEMPTS; attempt++) {
      let fetched = null;

      try {
        fetched = await fetchFile(graph, entry, signal);
        const written = await publish(async () => {
          if (signal) signal.throwIfAborted();
          await storage.writeFrom(blogID, path, fetched.tmp);
          return true;
        });
        if (written) {
          const loaded = await known();
          loaded.set(fetched.sha1, hexOf(fetched.hash));
        }
        lastError = null;
        break;
      } catch (err) {
        if (cancelled(err, signal)) throw err;
        if (classify(err, SOURCES.APPLY).persist) {
          err.source = SOURCES.APPLY;
          throw err;
        }
        lastError = err;
        if (!isRetryable(err)) break;
      } finally {
        if (fetched) await fs.remove(fetched.tmp).catch(noop);
      }
    }

    if (lastError) {
      if (lastError.code === "ENAMETOOLONG") {
        summary.skipped++;
        tick("Skipping", path, "name too long");
      } else {
        fail("download", path, lastError, entry.id);
      }
      return false;
    }

    summary.downloaded++;
    const when = modified.get(entry.id);
    if (ctx.startedAt && when && modifiedSince(when, ctx.startedAt))
      summary.modifiedDuringWalk++;
    return true;
  };

  const limit = Limiter(MAX_CONCURRENT_DOWNLOADS);
  let aborted = false;
  const started = downloads.map((path) => {
    const promise = limit(() => (aborted ? false : download(path)));
    promise.catch(noop);
    return promise;
  });

  // Each file is handed on as soon as its own download is done, in order.
  // Before this returns or throws every download has finished, so nothing
  // writes into the folder once the lock is released.
  try {
    for (let i = 0; i < downloads.length; i++) {
      const changed = await started[i];
      if (!changed) continue;
      const entry = newListing.get(downloads[i]);
      await mark(downloads[i], modified.get(entry.id));
    }
  } finally {
    aborted = true;
    await Promise.allSettled(started);
  }

  if (loading) {
    const loaded = await loading;
    await loaded.save({ complete: full && !ctx.keepLocal && !summary.failed });
  }

  // Not once a disconnect has dropped the account, which this would bring
  // back
  if (signal) signal.throwIfAborted();

  // Failed items are retried by the next sync, and keep their old entries
  // in the map until then, so the next diff sees their change again. One
  // given up on is saved as it is in OneDrive, for the daily resync.
  const failedKeys = new Set([...failedIDs].map(resolve.keyOf));
  const givenUp = new Set(
    await retry.update(blogID, {
      failed: [...failedIDs],
      succeeded: [...pending.keys()].filter(
        (id) => !failedKeys.has(resolve.keyOf(id))
      ),
    })
  );

  for (const id of failedIDs) {
    if (givenUp.has(id)) {
      log("Giving up on item", id, "until the next full resync");
      continue;
    }
    if (full) {
      applied.items.delete(id);
    } else {
      applied.changed.delete(id);
      applied.removed.delete(id);
    }
  }

  if (summary.failed) log(`${summary.failed} paths failed: they are retried`);

  // The item map first: should the process die between the two, the next
  // sync applies the same delta to it again, which changes nothing
  if (full) await items.replace(blogID, applied.items);
  else await items.save(blogID, applied.changed, [...applied.removed]);

  const changes = { delta_link: delta.deltaLink };
  if (!keepsErrorAfterDownload(account)) changes.error_code = 0;
  if (ctx.stampLastSync !== false) changes.last_sync = Date.now();
  if (applied.rootName) changes.folder = applied.rootName;

  if (signal) signal.throwIfAborted();
  await database().set(blogID, changes);

  if (progress) progress.finish("Finished processing folder");

  return summary;
}

// Takes the folder lock and syncs. Rejects with "Failed to acquire folder
// lock" when the folder is busy, which clients/util/followUpSync relies on.
async function sync(blogID, options) {
  return Sync(blogID, function (folder) {
    return syncBlog(blogID, folder, options);
  });
}

// One sync, under the caller's lock: folder is the lock's (app/sync). Changes
// go into Blot's folder and each changed path is queued to be built. options:
// { full, stampLastSync }. Resolves to the summary; resolves early, with the
// error stored on the account, when OneDrive can't be read.
async function syncBlog(blogID, folder, options = {}) {
  const { signal } = folder;
  const log = folder.log || noop;

  const account = await database().get(blogID);

  if (!account || !account.folder_id) {
    log("Skipping sync: no OneDrive account for this site");
    return emptySummary();
  }

  // The first transfer to OneDrive hasn't finished: OneDrive lacks files
  // Blot has, and a sync would remove them from Blot's folder
  if (account.transfer_pending) {
    log("Skipping sync: the transfer to OneDrive has not finished");
    return emptySummary();
  }

  let graph;

  try {
    graph = await Graph(blogID, { signal });
  } catch (err) {
    if (cancelled(err, signal)) throw err;
    log("Error creating the Graph client", err);
    await persistError(blogID, err, SOURCES.AUTH);
    return emptySummary();
  }

  folder.status("Fetching changes from OneDrive");

  try {
    const summary = await run(blogID, {
      graph,
      account,
      signal,
      log,
      status: folder.status,
      mark: (path, modified) =>
        folder.queue(
          path,
          modified ? { modified, since: "onedrive-modified" } : undefined
        ),
      expect: folder.expect,
      full: !!options.full,
      stampLastSync: options.stampLastSync,
    });
    if (!summary.failed) log("Folder in sync with OneDrive");
    return summary;
  } catch (err) {
    if (cancelled(err, signal) || !err.source) throw err;
    console.log(clfdate(), "OneDrive sync error", blogID, err.message);
    await persistError(blogID, err, err.source);
    const summary = emptySummary();
    summary.failed = 1;
    summary.firstError = err.message;
    return summary;
  }
}

module.exports = sync;
module.exports.sync = sync;
module.exports.syncBlog = syncBlog;
module.exports.run = run;
module.exports.enumerate = enumerate;
module.exports.localListing = localListing;
module.exports.localMatches = localMatches;
module.exports.hexOf = hexOf;
module.exports.cancelled = cancelled;
module.exports.hashes = hashes;
