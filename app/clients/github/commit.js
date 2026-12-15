const crypto = require("crypto");
const fs = require("fs-extra");
const api = require("./api");
const database = require("./database");
const hashes = require("./util/hashes");
const blobSha = require("./util/blobSha");
const shouldIgnoreFile = require("clients/util/shouldIgnoreFile");

// Commits changes to a site's folder in its repository as one commit made
// with the Git Database API (#3354, "Blot's writes"): blobs for new files, a
// tree on the branch tip's tree, a commit on the tip, then a move of the
// branch. The commit is made with the installation token, so GitHub shows
// the App's bot as its author.
//
//   commitChanges(blogID, changes, { message, signal, replace })
//
// changes is [{ path, contents }] (a Buffer or string), [{ path, sourcePath }]
// (a file on disk, read one at a time), [{ path, read }] (read is an async
// function resolving to the bytes, called only when the file's blob is
// uploaded, so a whole folder is never held in memory) or
// [{ path, remove: true }]; paths are
// in the site's folder and the site's folder's own path in the repository is
// put in front of them. Later changes to a path win. Removing a folder
// removes every file under it, and removing a path the repository doesn't
// have is not an error. Resolves to { sha } of the new commit, or
// { sha: null } when the repository already had exactly this.
//
// replace makes the site's folder in the repository exactly the given files:
// everything else in it goes, everything outside it stays (for a site on the
// whole repository, that is the whole tree).
//
// options.progress(done, total, path) is called after each file is uploaded.
//
// Every path is checked before the first request, and the whole batch is
// refused if one is bad. Files over GitHub's 100 MB limit are refused too.
//
// A branch that moved under us (another site on the repository, or a push) is
// not a fast-forward: the tree and commit are made again on the new tip, up
// to ATTEMPTS times, reusing the blobs, then GITHUB_BRANCH_BUSY. An empty
// repository has no branch and refuses the Git Database API, so its first
// file goes in with the Contents API and the rest follow on top of it.
//
// It never changes last_commit_sha: that is the sync's cursor, and this
// commit's parent may hold pushes the sync hasn't pulled yet. The next pull
// sees this commit too and finds its files in place by their hashes, which
// is why each written file's blob SHA is recorded (util/hashes.js).
//
// Called inside a sync of the blog, which holds the folder's lock.

const ATTEMPTS = 5;
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const FILE_MODE = "100644";

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

// "/a//b/" -> "a/b". Refuses an empty path and ".."; with writing, a path
// the client ignores too.
function normalize(path, { writing } = {}) {
  const parts = String(path || "")
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part && part !== ".");

  if (!parts.length) throw fail("GITHUB_BAD_PATH", "Empty path");
  if (parts.includes("..")) {
    throw fail("GITHUB_BAD_PATH", "Path leaves the folder: " + path);
  }
  if (writing && shouldIgnoreFile(parts.join("/"))) {
    throw fail("GITHUB_BAD_PATH", "Cannot write ignored file: " + path);
  }

  return parts.join("/");
}

function messageFor(changes, message) {
  if (message) return message;
  if (changes.length === 1) {
    return (changes[0].remove ? "Remove /" : "Update /") + changes[0].path;
  }
  return "Update " + changes.length + " files";
}

// Checks every change, reading nothing but sizes, and resolves to them
// with normalised paths
async function prepare(changes) {
  const prepared = [];

  for (const change of changes) {
    if (change.remove) {
      prepared.push({ path: normalize(change.path), remove: true });
      continue;
    }

    const path = normalize(change.path, { writing: true });
    let size;

    if (change.sourcePath) size = (await fs.stat(change.sourcePath)).size;
    else if (typeof change.read === "function")
      size = 0; // checked when read
    else if (change.contents !== undefined && change.contents !== null) {
      size = Buffer.byteLength(change.contents);
    } else throw fail("GITHUB_BAD_PATH", "No contents for " + path);

    if (size > MAX_FILE_BYTES) {
      throw fail("GITHUB_FILE_TOO_LARGE", path + " is over 100 MB");
    }

    prepared.push({
      path,
      contents: change.contents,
      sourcePath: change.sourcePath,
      read: change.read,
    });
  }

  return prepared;
}

async function commitChanges(blogID, changes, options = {}) {
  const { signal, replace = false, progress } = options;
  const prepared = await prepare(changes);

  if (!prepared.length && !replace) return { sha: null };

  const record = await database.get(blogID);
  if (!record || !record.owner || !record.repo || !record.installation_id) {
    throw fail("GITHUB_NOT_CONNECTED", "No GitHub repository for " + blogID);
  }

  // The person who connected the site can no longer push to the repository
  // (access.js): Blot commits nothing for it until it is reconnected
  if (record.error === "ACCESS_LOST") {
    throw fail(
      "GITHUB_ACCESS_LOST",
      "The GitHub account that connected this site can no longer push to its repository"
    );
  }

  const { owner, repo, branch, installation_id } = record;
  const prefix = String(record.path || "")
    .split("/")
    .filter(Boolean)
    .join("/");
  const inRepo = (path) => (prefix ? prefix + "/" + path : path);
  const message = messageFor(prepared, options.message);

  const step = async (fn) => {
    if (signal) signal.throwIfAborted();
    return fn();
  };
  const token = () =>
    step(() => api.installationToken(installation_id, { signal }));

  // Each written file's SHA-1 and blob SHA, kept across attempts so a retry
  // doesn't upload it again
  const blobs = new Map();

  let uploaded = 0;
  const total = prepared.filter((change) => !change.remove).length;
  const uploadedFile = (change) => {
    if (progress) progress(++uploaded, total, change.path);
  };

  async function readBytes(change) {
    if (change.sourcePath) return fs.readFile(change.sourcePath);
    if (change.read) {
      const bytes = Buffer.from(await change.read());
      if (bytes.length > MAX_FILE_BYTES) {
        throw fail("GITHUB_FILE_TOO_LARGE", change.path + " is over 100 MB");
      }
      return bytes;
    }
    return Buffer.isBuffer(change.contents)
      ? change.contents
      : Buffer.from(change.contents);
  }

  async function uploadBlob(t, change) {
    if (blobs.has(change)) return blobs.get(change);
    const bytes = await readBytes(change);
    const sha = await step(() =>
      api.createBlob(t, owner, repo, bytes, { signal })
    );
    const blob = {
      sha,
      sha1: crypto.createHash("sha1").update(bytes).digest("hex"),
    };
    blobs.set(change, blob);
    uploadedFile(change);
    return blob;
  }

  // The branch's tip { sha, tree_sha }, or null when the repository is empty
  async function currentTip() {
    const t = await token();
    try {
      return await step(() =>
        api.getBranch(t, owner, repo, branch, { signal })
      );
    } catch (err) {
      if (err.code === "GITHUB_NOT_FOUND") return null;
      throw err;
    }
  }

  // Trees' entries by name, kept for the call: a tree's SHA never changes
  const trees = new Map();

  async function listTree(t, sha) {
    if (!trees.has(sha)) {
      const tree = await step(() =>
        api.getTree(t, owner, repo, sha, { signal })
      );
      trees.set(sha, new Map(tree.tree.map((entry) => [entry.path, entry])));
    }
    return trees.get(sha);
  }

  // The entry at a path under a tree, or null
  async function entryAt(t, treeSha, path) {
    let entry = { type: "tree", sha: treeSha };

    for (const part of path ? path.split("/") : []) {
      if (entry.type !== "tree") return null;
      entry = (await listTree(t, entry.sha)).get(part);
      if (!entry) return null;
    }

    return entry;
  }

  // Every file under a folder's tree, as paths relative to the folder
  async function filesUnder(t, treeSha) {
    const tree = await step(() =>
      api.getTree(t, owner, repo, treeSha, { recursive: true, signal })
    );
    if (tree.truncated) {
      throw fail("GITHUB_TREE_TRUNCATED", "The folder is too big to list");
    }
    return tree.tree.filter((e) => e.type !== "tree").map((e) => e.path);
  }

  // The tree entries to lay on the tip's tree. Removals are only for what
  // the tip has, since GitHub refuses to remove a path that isn't there.
  async function entriesFor(t, tipTree, changing, replacing) {
    // repository path -> blob SHA, or null to remove it
    const wanted = new Map();

    for (const change of changing) {
      const path = inRepo(change.path);

      if (!change.remove) {
        wanted.set(path, (await uploadBlob(t, change)).sha);
        continue;
      }

      for (const key of [...wanted.keys()]) {
        if (key === path || key.startsWith(path + "/")) wanted.delete(key);
      }

      const entry = tipTree && (await entryAt(t, tipTree, path));
      if (!entry) continue;

      if (entry.type === "tree") {
        for (const file of await filesUnder(t, entry.sha)) {
          wanted.set(path + "/" + file, null);
        }
      } else wanted.set(path, null);
    }

    if (replacing && tipTree) {
      const folder = await entryAt(t, tipTree, prefix);
      if (folder && folder.type === "tree") {
        for (const file of await filesUnder(t, folder.sha)) {
          if (!wanted.has(inRepo(file))) wanted.set(inRepo(file), null);
        }
      }
    }

    return [...wanted].map(([path, sha]) => ({
      path,
      mode: FILE_MODE,
      type: "blob",
      sha,
    }));
  }

  let tip = await currentTip();
  let sha = null;
  let changing = prepared;
  let replacing = replace;

  // An empty repository has no branch, and the Git Database API refuses it:
  // the first file goes in with the Contents API, which makes the first
  // commit and the branch, and the rest follow on top
  if (!tip) {
    const first = prepared.find((change) => !change.remove);
    if (!first) return { sha: null };

    const t = await token();
    const bytes = await readBytes(first);
    const created = await step(() =>
      api.putContents(t, owner, repo, inRepo(first.path), {
        message,
        contents: bytes,
        branch,
        signal,
      })
    );

    sha = created.commit.sha;
    uploadedFile(first);
    blobs.set(first, {
      sha: blobSha(bytes),
      sha1: crypto.createHash("sha1").update(bytes).digest("hex"),
    });
    changing = prepared.filter((change) => change !== first);
    replacing = false;
    tip = await currentTip();
  }

  for (let attempt = 1; tip && (changing.length || replacing); attempt++) {
    const t = await token();
    const wholeTree = replacing && !prefix;
    const entries = await entriesFor(
      t,
      wholeTree ? null : tip.tree_sha,
      changing,
      replacing
    );

    if (!entries.length && !wholeTree) break;

    const tree = await step(() =>
      api.createTree(t, owner, repo, {
        base_tree: wholeTree ? undefined : tip.tree_sha,
        tree: entries,
        signal,
      })
    );

    // The repository already has exactly this
    if (tree.sha === tip.tree_sha) break;

    const commit = await step(() =>
      api.createCommit(t, owner, repo, {
        message,
        tree: tree.sha,
        parents: [tip.sha],
        signal,
      })
    );

    try {
      await step(() =>
        api.updateRef(t, owner, repo, "heads/" + branch, commit.sha, {
          force: false,
          signal,
        })
      );
      sha = commit.sha;
      break;
    } catch (err) {
      if (err.code !== "GITHUB_UNPROCESSABLE") throw err;
      if (attempt >= ATTEMPTS) {
        throw fail(
          "GITHUB_BRANCH_BUSY",
          "The branch of " + owner + "/" + repo + " kept moving"
        );
      }
      // Rebuilt on the new tip, with the blobs already made
      tip = await currentTip();
      if (!tip) throw err;
    }
  }

  // So the sync that follows this commit's push needn't download the files
  if (sha) {
    for (const blob of blobs.values()) {
      if (blob.sha) await hashes.add(blogID, blob.sha1, blob.sha);
    }
  }

  return { sha };
}

module.exports = commitChanges;
module.exports.commitChanges = commitChanges;
module.exports.normalize = normalize;
