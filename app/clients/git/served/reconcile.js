// Finds the files in a blog's folder which master no longer has, for a sync
// which had to compare from nothing because the commit Blot last applied is
// lost (./sync.js): the record is gone, or a force push rewrote the history
// it named and the store no longer has it. Diffing from the empty tree writes
// every file in master, but says nothing of files deleted since, so the folder
// itself is the other side of the comparison.
//
//   const extra = await reconcile({ blogID, reader, kept, log })
//
// kept is a Set of the paths master has, without a leading slash and in NFC
// (what ./materialize.js resolved, with the paths it failed to write). Resolves
// with the paths to remove, in the same form. Nothing is removed here: the
// sync adds them to the paths to retry (blog:<id>:git:retry) first, then
// materialize removes and passes them on as it does any retried path master
// lacks, so a sync cut off part way leaves them to the next one.
//
// A file in the folder which master lacks is left alone if git was never going
// to track it, or if it may exist nowhere else:
//
//   - a path materialize would never touch (a .git directory, say);
//   - one shouldIgnoreFile skips, as setup (./create.js) left it out;
//   - a placeholder Blot wrote for a file it could not download, which setup
//     left out too;
//   - a draft's preview (app/sync/update/drafts.js), which Blot writes and
//     commits itself;
//   - one the folder's .gitignore files exclude, as setup left those out;
//   - one whose bytes are not a blob the store has: it was never committed
//     (setup left it out under a .gitignore rule since changed, or Blot wrote
//     it and its commit failed), so the folder holds its only copy. A file
//     deleted from master was committed once, so the store still has it.
//
// A file at the path of a symbolic link or submodule in master is removed:
// materialize never writes one.
const crypto = require("crypto");
const path = require("path");
const storage = require("../../../storage/folder");
const shouldIgnoreFile = require("../../util/shouldIgnoreFile");
const { safeParts } = require("./materialize");
const { ignoredByGit } = require("./create");

// The names drafts.js gives a draft's preview
function isPreview(file) {
  const name = path.posix.basename(file);
  return name.endsWith(".preview.html") || name.startsWith("[preview]");
}

// The git blob ID of the file's bytes, or null if it can't be read
async function blobID(blogID, file) {
  let stat;

  try {
    stat = await storage.stat(blogID, file);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ELOOP") return null;
    throw err;
  }
  if (stat.isDirectory) return null;

  const hash = crypto.createHash("sha1").update("blob " + stat.size + "\0");
  let size = 0;

  for await (const chunk of storage.createReadStream(blogID, file)) {
    size += chunk.length;
    if (size > stat.size) return null;
    hash.update(chunk);
  }

  return size === stat.size ? hash.digest("hex") : null;
}

async function reconcile({ blogID, reader, kept, log = function () {} }) {
  const extra = [];

  for await (const file of storage.walk(blogID, "/")) {
    const relative = file.slice(1);

    if (kept.has(relative.normalize("NFC"))) continue;
    if (!safeParts(relative)) continue;
    if (shouldIgnoreFile(file)) continue;
    if (isPreview(relative)) continue;
    if (await storage.isPlaceholder(blogID, file)) continue;

    extra.push(relative);
  }

  const ignored = await ignoredByGit(blogID, extra);
  const found = [];
  let uncommitted = 0;

  for (const file of extra) {
    if (ignored.has(file)) continue;

    const oid = await blobID(blogID, "/" + file);
    if (!oid || !(await reader.has(oid))) {
      log(
        "Keeping " +
          JSON.stringify(file) +
          ": master lacks it, but it was never committed"
      );
      uncommitted++;
      continue;
    }

    found.push(file.normalize("NFC"));
  }

  log(
    "Found " +
      found.length +
      " files master does not have, kept " +
      ignored.size +
      " which git ignores and " +
      uncommitted +
      " never committed"
  );

  return found;
}

module.exports = reconcile;
