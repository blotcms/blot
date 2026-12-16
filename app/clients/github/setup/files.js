const storage = require("../../../storage/folder");
const drafts = require("../../../sync/update/drafts");
const shouldIgnoreFile = require("../../util/shouldIgnoreFile");
const api = require("../api");

// What each side of a new connection has, for deciding what to copy
// (direction.js) and for the upload (transfer.js).

// GitHub's limit for a blob in the API
const MAX_FILE_BYTES = 100 * 1024 * 1024;

// The paths ("/a/b.txt") of the files in Blot's folder worth copying: not
// the files every client ignores or draft previews (Blot makes those, and
// makes them again). Files too large for GitHub are included, so a site
// with one counts as having files and the upload can refuse it rather than
// a full pull deleting it.
async function* blotFiles(blogID) {
  try {
    for await (const path of storage.walk(blogID, "/")) {
      if (shouldIgnoreFile(path)) continue;
      if (await drafts.isPreview(blogID, path)) continue;

      yield path;
    }
  } catch (err) {
    // A folder that doesn't exist yet has no files
    if (!(err instanceof storage.NotFoundError)) throw err;
  }
}

// Whether Blot's folder has any file worth copying. Stops at the first.
async function blotHasFiles(blogID) {
  const files = blotFiles(blogID);
  const first = await files.next();
  await files.return();
  return !first.done;
}

// Whether the site's folder in the repository, at the tip of its branch,
// has any file. An empty repository has none, and neither has a folder that
// isn't there yet. Git keeps no empty folders, so anything in the folder's
// tree (but a submodule) means a file somewhere under it.
async function repoHasFiles(record, { signal } = {}) {
  const { owner, repo, branch, installation_id } = record;
  const token = await api.installationToken(installation_id, { signal });
  let tip;

  try {
    tip = await api.getBranch(token, owner, repo, branch, { signal });
  } catch (err) {
    if (err.code === "GITHUB_NOT_FOUND") return false;
    throw err;
  }

  let sha = tip.tree_sha;

  for (const name of String(record.path || "")
    .split("/")
    .filter(Boolean)) {
    const level = await api.getTree(token, owner, repo, sha, { signal });
    const entry = level.tree.find(
      (item) => item.path === name && item.type === "tree"
    );
    if (!entry) return false;
    sha = entry.sha;
  }

  const folder = await api.getTree(token, owner, repo, sha, { signal });

  return folder.tree.some((item) => item.type !== "commit");
}

module.exports = { blotFiles, blotHasFiles, repoHasFiles, MAX_FILE_BYTES };
