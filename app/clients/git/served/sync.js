// A blog's sync from the git store (#2259), inside sync.js's sync(blogID) and
// so its folder lock: the blog folder is brought from the commit Blot last
// applied (blog:<id>:git:applied) to master in the store's newest manifest,
// by ./materialize.js, and each changed path is passed to Blot
// (folder.queue, in series), which puts it in the blog's build queue
// (sync/buildQueue.js) to be built after the sync, not before it returns. The
// applied commit is moved on once every path is queued; a Redis outage stops
// it, so the next sync applies the same range again. Applying a path twice is
// harmless.
//
// If no commit has been applied, or the store does not have the applied
// commit (a force push, then a rewrite), the sync starts from the empty tree:
// every file in master is written, then ./reconcile.js compares master with
// the folder itself. The files master no longer has go in blog:<id>:git:retry
// before anything is removed, then materialize removes and passes them on as
// it does any retried path master lacks. The empty tree is recorded as
// applied before it starts, so a sync cut off part way starts from it again,
// with those paths still to retry.
//
// A file materialize can't write (its blob can't be read from the store) is
// left as it was and not queued, and the rest of the push is applied and the
// commit recorded all the same, with that path in blog:<id>:git:retry. The
// sync then rejects, with the site's status naming the file, so the push's
// follow-up (clients/util/followUpSync) runs it again after a wait, and every
// sync tries the paths in that set again, whether or not master has moved.
//
// The sync does not check the whole tree for links and submodules: a push
// is refused if master's new tree adds one (store/receive.js,
// regularFilesOnly), and ./materialize.js never writes one.
const database = require("../database");
const manifest = require("../store/manifest");
const createReader = require("../store/reader");
const { parseCommit } = require("../store/objects");
const isRedisUnavailableError =
  require("../../../helper/redisUnavailable").isRedisUnavailableError;
const materialize = require("./materialize");
const reconcile = require("./reconcile");
const context = require("./context");

const { EMPTY_TREE } = materialize;
const MASTER = "refs/heads/master";

// Looked up on the module each time, so a spec can watch them
const getApplied = (...args) => database.getApplied(...args);
const setApplied = (...args) => database.setApplied(...args);
const getRetry = (...args) => database.getRetry(...args);
const setRetry = (...args) => database.setRetry(...args);
const addRetry = (...args) => database.addRetry(...args);

// The message for the site's status naming the files a sync couldn't write
function unwritten(failed) {
  const what = failed.length === 1 ? "/" + failed[0] : failed.length + " files";
  return "Error: could not apply " + what;
}

// The commit's committer time in ms, so the sync can log how long its changes
// took to go live. It counts from the commit, not the push, so it includes
// any time the commit waited before it was pushed. Undefined if the commit
// can't be read or parsed: the sync goes on without the measure.
async function committerTime(reader, oid) {
  try {
    const found = await reader.read(oid);
    const { committer } = parseCommit(found.data);
    const seconds = Number(/ (\d+) [+-]\d{4}$/.exec(committer)[1]);
    return Number.isFinite(seconds) ? seconds * 1000 : undefined;
  } catch (err) {
    return undefined;
  }
}

async function hasCommit(reader, oid) {
  try {
    const found = await reader.read(oid);
    return !!found && found.type === "commit";
  } catch (err) {
    if (err.code === "NOT_FOUND") return false;
    throw err;
  }
}

// Stops a sync a disconnect has seized the lock from (sync.seize) before it
// writes anything more: the disconnect removes the applied commit, and one
// recorded after it would be where a later connection starts
function stopIfCancelled(folder) {
  if (folder.signal) folder.signal.throwIfAborted();
}

// folder is what the sync lock gives: { log, queue(path), signal }
async function sync(blogID, folder) {
  const store = context.storeFor(blogID);
  const cache = context.cache();
  const current = await manifest.read(store);

  if (manifest.isEmpty(current))
    throw new Error("The git store has no copy of this repository");

  const commit = current.refs[MASTER];

  if (!commit) {
    folder.log("No master in the store, nothing to apply");
    return;
  }

  const reader = createReader({
    store,
    cache,
    manifest: current,
    scratch: cache,
  });
  let base = await getApplied(blogID);

  if (base && base !== EMPTY_TREE && !(await hasCommit(reader, base))) {
    folder.log(
      `Applied commit ${base} is not in the store, comparing from nothing`
    );
    base = null;
  }

  if (!base) {
    base = EMPTY_TREE;
    stopIfCancelled(folder);
    await setApplied(blogID, base);
  }

  const retry = await getRetry(blogID);

  if (base === commit && !retry.length) {
    folder.log("No changes to repo");
    return;
  }

  folder.log(`Comparing ${base} with ${commit} in the store`);
  if (retry.length)
    folder.log(`Trying ${retry.length} files an earlier sync could not write`);

  const failed = [];
  const paths = await materialize({
    blogID,
    reader,
    from: base,
    to: commit,
    log: folder.log,
    retry,
    failed,
  });

  // Diffing from nothing says nothing of files deleted since the commit which
  // was lost: the folder is compared with master instead
  if (base === EMPTY_TREE) {
    stopIfCancelled(folder);
    const kept = new Set(paths.concat(failed.map((f) => f.normalize("NFC"))));
    const extra = await reconcile({ blogID, reader, kept, log: folder.log });

    if (extra.length) {
      // Recorded before anything is removed, so a sync cut off part way
      // (Redis, a deploy, a disconnect) leaves them to the next, which
      // removes and queues each one as it does any retried path master lacks
      stopIfCancelled(folder);
      await addRetry(blogID, extra);
      paths.push(
        ...(await materialize({
          blogID,
          reader,
          from: commit,
          to: commit,
          log: folder.log,
          retry: extra,
          failed,
        }))
      );
    }
  }

  folder.log(`Found ${paths.length} changes to git repo`);
  paths.forEach((path) => folder.log("/" + path, "changed"));

  // The progress bar reads "x of y" while they are queued
  if (folder.expect) await folder.expect(paths.length);

  const committed = await committerTime(reader, commit);

  // The files are on disk already: each path is queued to be built, and the
  // builds run afterwards (a slice at the end of this sync, then the build
  // queue's alarm), so the commit below no longer waits for them
  for (const path of paths) {
    let err = null;

    stopIfCancelled(folder);

    try {
      await folder.queue(path, { modified: committed, since: "git-commit" });
    } catch (e) {
      err = e;
    }

    // Redis cannot take the write, so this path and those after it are not
    // queued. Stop before recording the commit as applied: the next
    // sync starts from the old one.
    if (err && isRedisUnavailableError(err)) {
      folder.log(
        "Redis unavailable, the next sync will apply these changes again"
      );
      throw err;
    }

    // Any other error does not stop the rest of the sync
    if (err) console.log("Git client:", err);
  }

  folder.log(`Queued ${paths.length} changes`);
  stopIfCancelled(folder);

  // Before the commit: if the commit can't be recorded, the next sync applies
  // the range again, which covers these paths too
  await setRetry(blogID, failed);
  await setApplied(blogID, commit);

  if (failed.length) {
    if (folder.status) folder.status(unwritten(failed));
    const named = failed.slice(0, 5).map((file) => JSON.stringify(file));
    if (failed.length > named.length)
      named.push(failed.length - named.length + " more");
    throw new Error(
      "Could not write " + named.join(", ") + ", the next sync tries again"
    );
  }
}

module.exports = sync;
