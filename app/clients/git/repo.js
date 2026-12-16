// The one place that knows how a blog's repository is served, written to and
// watched, so the rest of the git client asks for what it wants (serve this
// request, a push happened, commit this change, remove the repository) and
// does not talk to git's protocol or the store.
//
// The repository is in the git store (store/, served/), under <blogID>/git/
// in the storage bucket, keyed by the blog's ID: a change of handle moves
// nothing.
const lock = require("../../helper/lock");
const clfdate = require("../../helper/clfdate");
const treePath = require("./store/commit").treePath;

// Set with onPush
let pushed = function () {};
let prepare = null;
let abandon = null;

// The short lock on a blog's refs. It is held to move refs, by a push which
// has already been received and checked, by Blot's own commit and by a
// compaction, and never while a push is being received, so it is nothing like
// the sync's folder lock, which Blot's commits happen inside of. It expires by
// itself after a few seconds if the process holding it dies.
function refLockKey(blogID) {
  return "blog:" + blogID + ":git:ref-lock";
}

// Resolves to a function which releases the lock. Waits a few seconds for it,
// then rejects with code ELOCKED.
function holdRefLock(blogID) {
  return lock(refLockKey(blogID), {
    ttl: 10 * 1000,
    heartbeat: 3 * 1000,
    retries: 6,
    minTimeout: 250,
    onCompromised: function (err) {
      console.error(
        clfdate(),
        "Git: lost the ref lock of",
        blogID,
        err.message
      );
    },
  }).then(function (held) {
    return held.release;
  });
}

// What a push needs from the rest of Blot, see served/receive.js
function receiveHooks(blogID) {
  return {
    lock: function () {
      return holdRefLock(blogID);
    },
    prepare: function (master) {
      return prepare ? prepare(blogID, master.old, master.new) : undefined;
    },
    abandoned: function (master, prepared) {
      return abandon ? abandon(blogID, prepared) : undefined;
    },
    accepted: function (master, prepared) {
      pushed(blogID, master.old, master.new, prepared);
    },
  };
}

// Resolves to whether the blog has a repository in the store: one which
// is not empty. A failure to read the store is passed on.
async function exists(blogID) {
  const manifest = require("./store/manifest");
  const store = require("./served/context").storeFor(blogID);

  const current = await manifest.read(store);

  return !manifest.isEmpty(current);
}

// Serves a smart HTTP request (ref advertisement, fetch, push) for the blog's
// repository, from the store (served/reads.js; a push goes to
// served/receive.js). The request has been authenticated as having access to
// the blog, and its URL names the blog's current handle (req.gitHandle).
// Resolves with what served/reads.js resolves with: for a read from the
// store, the fields of its log line, among them op and outcome.
function handleSmartHttp(req, res, blogID, blog) {
  req.blogID = blogID;

  return require("./served/reads").handle(req, res, blog || { id: blogID }, {
    receive: function (req, res, blog) {
      return require("./served/receive").handle(
        req,
        res,
        blog,
        receiveHooks(blogID)
      );
    },
  });
}

// callback is called with (blogID, old, new, prepared) when a push has moved
// master, as soon as it has and before the client is told, whether or not the
// client is still there to be told. Blot's sync follows.
//
// options.prepare(blogID, old, new) runs just before a push moves master,
// while the refs are locked. It is where the sync is recorded durably, so
// that a push the client is told succeeded can't be lost to a crash; if it
// rejects, the push fails and nothing moves. What it resolves to is passed to
// callback. options.abandon(blogID, prepared) is called if the refs then did
// not move.
function onPush(callback, options) {
  pushed = callback;
  prepare = (options && options.prepare) || null;
  abandon = (options && options.abandon) || null;
}

// Removes the blog's repository from the store (served/remove.js). Never
// rejects: a failure is logged, and the monthly orphan sweep deletes what is
// left.
async function remove(blogID) {
  let removeBlog;

  try {
    removeBlog = require("./served/remove").removeBlog;
  } catch (err) {
    console.error(
      clfdate(),
      "[git-store-served] blog=" + blogID,
      "could not remove the store copy:",
      err.message
    );
    return;
  }

  try {
    await removeBlog(blogID);
  } catch (err) {
    // Never fails the caller
  }
}

// Makes one change to the blog's repository: writes the file, or removes it
// if contents is null, as a commit on master. Used by the client's write and
// remove methods.
//
//   await commit(blogID, { path: "/a.txt", contents: "A" })
//
// The file is changed in the blog folder too, before the commit. Only the
// file is, nothing else in the folder. See served/commit.js.
async function commit(blogID, change) {
  // Before anything is touched
  treePath(change.path);

  await require("./served/commit")(blogID, change);
}

// Writes many files from disk as one commit on master. Used by the client's
// writeMany.
//
//   await commitMany(blogID, [{ path: "/a.txt", sourcePath: "/tmp/a.txt" }])
//   await commitMany(blogID, files, { message: "Import from Ghost" })
//
// Every path is checked before anything is touched, and one refused path
// refuses them all, as does a file and a folder at one path. The commit is
// made first and the files are then copied into the blog folder, one at a
// time. Call it inside the blog's sync lock. See served/commit.js.
async function commitMany(blogID, files, options = {}) {
  if (!Array.isArray(files) || !files.length)
    throw new Error("commitMany needs a list of files");

  // Before anything is touched
  for (const file of files) {
    treePath(file.path);
    if (typeof file.sourcePath !== "string" || !file.sourcePath)
      throw new Error("Each file needs a sourcePath: " + file.path);
  }
  checkNoConflicts(files);

  await require("./served/commit").many(blogID, files, options);
}

// A batch with a file and a folder at one path (/a and /a/b), or two files
// whose paths differ only in case, is refused: the repository would take it,
// but the blog folder compares paths in any case and unicode form, and would
// refuse it part way through
function checkNoConflicts(files) {
  const seen = new Map();
  const folders = new Set();

  for (const file of files) {
    const exact = treePath(file.path).join("/");
    const parts = exact.toLowerCase().split("/");
    const key = parts.join("/");

    // The same path twice is fine: the later one wins
    if (folders.has(key) || (seen.has(key) && seen.get(key) !== exact))
      throw conflict(file.path);

    for (let i = 1; i < parts.length; i++) {
      const above = parts.slice(0, i).join("/");
      if (seen.has(above)) throw conflict(file.path);
      folders.add(above);
    }
    seen.set(key, exact);
  }
}

function conflict(path) {
  return Object.assign(
    new Error(
      "Cannot write two files, or a file and a folder, at one path: " + path
    ),
    { code: "EPATH" }
  );
}

module.exports = {
  exists: exists,
  remove: remove,
  handleSmartHttp: handleSmartHttp,
  onPush: onPush,
  commit: commit,
  commitMany: commitMany,
  holdRefLock: holdRefLock,
  receiveHooks: receiveHooks,
};
