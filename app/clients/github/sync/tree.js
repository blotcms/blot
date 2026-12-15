const api = require("../api");

// Reads the files of the site's folder in the repository at one commit's
// tree: resolves to a Map of path relative to the folder -> { sha, mode,
// size, type }, or null when the folder is not in the tree. An empty path
// is the whole repository.
//
// The folder's own tree is found by walking down the path one level at a
// time (cheap even in a big repository), then listed in one recursive
// request. GitHub cuts a recursive listing off past 100,000 entries or 7 MB
// and says so (truncated): then the folder is listed a directory at a time.

async function readFolder(
  token,
  owner,
  repo,
  rootTreeSha,
  folderPath,
  options
) {
  const { signal } = options || {};
  let sha = rootTreeSha;

  for (const name of String(folderPath || "")
    .split("/")
    .filter(Boolean)) {
    const level = await api.getTree(token, owner, repo, sha, { signal });
    const entry = level.tree.find(
      (item) => item.path === name && item.type === "tree"
    );
    if (!entry) return null;
    sha = entry.sha;
  }

  const files = new Map();
  const listing = await api.getTree(token, owner, repo, sha, {
    recursive: true,
    signal,
  });

  if (!listing.truncated) {
    for (const item of listing.tree) add(files, item.path, item);
    return files;
  }

  await listDirectory(token, owner, repo, sha, "", files, signal);
  return files;
}

async function listDirectory(token, owner, repo, sha, prefix, files, signal) {
  const level = await api.getTree(token, owner, repo, sha, { signal });

  for (const item of level.tree) {
    if (item.type === "tree") {
      await listDirectory(
        token,
        owner,
        repo,
        item.sha,
        prefix + item.path + "/",
        files,
        signal
      );
    } else {
      add(files, prefix + item.path, item);
    }
  }
}

function add(files, path, item) {
  if (item.type === "tree") return;
  files.set(path, {
    sha: item.sha,
    mode: item.mode,
    size: item.size,
    type: item.type,
  });
}

// Only regular files sync: not symbolic links (120000) or submodules (160000)
function isRegular(entry) {
  return entry.type === "blob" && /^100(644|755)$/.test(entry.mode);
}

module.exports = { readFolder, isRegular };
