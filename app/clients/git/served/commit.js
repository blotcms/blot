// Blot's own writes to a blog's repository in the git store (#2259):
// repo.commit and repo.commitMany.
//
// commit: the file is written to (or removed from) the blog folder through
// storage/folder first, and then committed with the store's commit()
// (store/commit.js), with Blot's identity and messages. A change that leaves
// the tree as it is (the same contents again, or a removal of a file the
// repository doesn't have) makes no commit. The commit holds the blog's ref
// lock for the whole call, so two of Blot's writes never lose a swap to each
// other; the store is given a lock which is already held. A push waits for
// the lock. One place in the background lane is taken before the lock, so the
// commit never waits for room with the lock held, which would hold up a push
// to the blog.
//
// commitMany: many files from disk as one commit, in the other order, so that
// whatever fails, the folder never has files the repository lacks:
//
//   1. The store hashes and deflates every file to scratch (commit.prepare),
//      without the ref lock or a place in the limiter. A missing source, a
//      total over the limit or no room in the cache fails here, with nothing
//      touched.
//   2. The commit is made in the store, in a place in the background lane.
//      The ref lock is held only around the manifest's swap, not while the
//      pack uploads, so a push is not kept waiting; a swap lost to a push is
//      made again on the new master by the store. A failure here (ELOCKED,
//      an upload, EMOVED, or "unknown") leaves the folder as it was.
//   3. The files are copied into the blog folder, one at a time.
//   4. Only then is the applied commit moved from the parent to the commit.
//
// If step 3 fails part way, the applied commit is still the parent, so the
// next sync of the blog (after a push, or a resync) brings the folder from
// the parent to master, writing every file of the commit from the store
// (served/sync.js and materialize.js diff from the applied commit). Running
// the import again does the same sooner: its commit changes nothing and its
// files are copied in again. It is logged with folder=behind.
//
// The caller holds the blog's sync lock (sync(blogID, fn)) around commitMany,
// as for any change to the folder. A push which lands meanwhile leaves its
// sync as a follow-up for when the lock is free (clients/util/followUpSync),
// which then brings the folder from this commit to the pushed one, so the
// folder and the repository agree.
//
// After a commit, the applied commit is moved from the parent to the commit
// (only if it is still the parent: otherwise an earlier push has not been
// applied, and the next sync applies Blot's change again, which is harmless),
// and a compaction (./upkeep.js) is asked for in the background.
//
// An outcome of "unknown" fails the write: the commit may have landed, so
// nothing that depends on it moves, and the next sync brings the folder to
// whatever the store holds. A store with no copy of the repository fails the
// write too, before the folder is touched, rather than starting a new
// history.
//
// One line per call:
//
//   [git-store-served] blog=<id> op=write|write-many outcome=ok|unchanged|unknown|error ms=...
//
// with files=<count> for write-many, and folder=behind when the commit was
// made and the folder could not be written.
const clfdate = require("../../../helper/clfdate");
const storage = require("../../../storage/folder");
const limiter = require("../limiter");
const database = require("../database");
const manifest = require("../store/manifest");
const storeCommit = require("../store/commit");
const { measure } = require("./counting");
const context = require("./context");
const upkeep = require("./upkeep");
const log = require("./log");

const detailOf = (err) => (err && (err.code || err.name)) || "error";

// The lock released, and a failure to release it logged: the lock expires by
// itself, and a commit that worked still worked
async function releaseQuietly(release, blogID) {
  await Promise.resolve()
    .then(release)
    .catch(function (err) {
      console.error(
        clfdate(),
        "Git: could not release the ref lock of",
        blogID,
        err && err.message
      );
    });
}

// Before the folder is touched: a write the store could not take would
// leave the folder ahead of the repository
async function checkStore(blogID, store, fields) {
  if (manifest.isEmpty(await manifest.read(store))) {
    log({ ...fields, outcome: "error", detail: "the store has no copy" });
    throw new Error("The git store has no copy of the repository of " + blogID);
  }
}

// The commit is recorded as applied, and a compaction asked for. The
// repository's first commit has no parent. Redis being unavailable is no
// reason to fail a write that is already committed: the next sync applies it
// again, which is harmless.
async function afterCommit(blogID, result) {
  if (result.parent) {
    await database
      .advanceApplied(blogID, result.parent, result.commit)
      .catch(function (err) {
        console.error(
          clfdate(),
          "Git: could not record the applied commit of",
          blogID,
          err && err.message
        );
      });
  }

  upkeep.compactAfter(blogID, result.manifest);
}

// change is { path, contents }, contents null to remove the file
async function commit(blogID, change) {
  const started = Date.now();
  const removing = change.contents === null || change.contents === undefined;
  const fields = { blog: blogID, op: "write" };
  let result;

  const store = context.storeFor(blogID);
  const cache = context.cache();

  await checkStore(blogID, store, fields);

  if (removing) await storage.remove(blogID, change.path);
  else await storage.write(blogID, change.path, change.contents);

  try {
    const measured = await measure(() =>
      limiter.run("background", async function () {
        const release = await require("../repo").holdRefLock(blogID);

        try {
          return await storeCommit({
            store,
            cache,
            // Already held, for the whole call
            lock: (fn) => fn(),
            path: change.path,
            contents: removing ? undefined : change.contents,
            remove: removing,
          });
        } finally {
          await releaseQuietly(release, blogID);
        }
      })
    );

    result = measured.result;
    Object.assign(fields, {
      ms: Date.now() - started,
      requests: measured.counts.requests,
      bytesUp: measured.counts.bytesUp,
      seq: result.seq,
    });
  } catch (err) {
    log({
      ...fields,
      outcome: "error",
      ms: Date.now() - started,
      detail: detailOf(err),
    });
    throw err;
  }

  if (result.outcome === "unknown") {
    log({
      ...fields,
      outcome: "unknown",
      detail:
        (result.error && (result.error.code || result.error.name)) || "unknown",
    });
    throw new Error(
      "Blot could not confirm whether the change to " +
        change.path +
        " was saved"
    );
  }

  if (!result.changed) {
    log({ ...fields, outcome: "unchanged" });
    return result;
  }

  log({ ...fields, outcome: "ok" });
  await afterCommit(blogID, result);
  return result;
}

// files is [{ path, sourcePath }]: each file's path in the blog folder and the
// file on disk to copy there, which stays the caller's. The paths have been
// checked (repo.commitMany). options.message, if given, is the commit's
// message (one line).
async function commitMany(blogID, files, options = {}) {
  const started = Date.now();
  const fields = { blog: blogID, op: "write-many", files: files.length };
  const failed = (err, extra) => {
    log({
      ...fields,
      outcome: "error",
      ms: Date.now() - started,
      ...extra,
      detail: detailOf(err),
    });
    return err;
  };

  const store = context.storeFor(blogID);
  const cache = context.cache();

  await checkStore(blogID, store, fields);

  // 1. Every file hashed and deflated, with nothing touched and no lock held
  let prepared;
  try {
    prepared = await storeCommit.prepare({
      cache,
      changes: files.map((file) => ({
        path: file.path,
        sourcePath: file.sourcePath,
      })),
    });
  } catch (err) {
    throw failed(err);
  }

  // 2. The commit, with the ref lock held only around the swap
  let result;
  try {
    const measured = await measure(() =>
      limiter.run("background", () =>
        storeCommit({
          store,
          cache,
          lock: async (fn) => {
            const release = await require("../repo").holdRefLock(blogID);
            try {
              return await fn();
            } finally {
              await releaseQuietly(release, blogID);
            }
          },
          prepared,
          message: options.message,
        })
      )
    );

    result = measured.result;
    Object.assign(fields, {
      requests: measured.counts.requests,
      bytesUp: measured.counts.bytesUp,
      seq: result.seq,
    });
  } catch (err) {
    throw failed(err);
  } finally {
    await prepared.release();
  }

  if (result.outcome === "unknown") {
    log({
      ...fields,
      outcome: "unknown",
      ms: Date.now() - started,
      detail:
        (result.error && (result.error.code || result.error.name)) || "unknown",
    });
    throw new Error(
      "Blot could not confirm whether the change to " +
        files.length +
        " files was saved"
    );
  }

  // 3. The folder, which the next sync brings to master if this fails
  try {
    for (const file of files)
      await storage.writeFrom(blogID, file.path, file.sourcePath);
  } catch (err) {
    if (result.changed) upkeep.compactAfter(blogID, result.manifest);
    throw failed(err, { folder: "behind" });
  }

  fields.ms = Date.now() - started;

  if (!result.changed) {
    log({ ...fields, outcome: "unchanged" });
    return result;
  }

  log({ ...fields, outcome: "ok" });

  // 4. Only now is the commit applied
  await afterCommit(blogID, result);
  return result;
}

module.exports = commit;
module.exports.many = commitMany;
