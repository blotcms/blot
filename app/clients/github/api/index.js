const { request, send, paginate, CODES } = require("./request");
const tokens = require("./tokens");

// The only module that talks to GitHub. Small helpers for the endpoints the
// client uses, each taking a token (an installation token from tokens.js,
// or the person's user token where named userToken) and, last, options with
// an AbortSignal as signal. They resolve to the parts of GitHub's answers
// the client needs and throw request.js's errors.
//
// An empty repository (no commits yet) throws GITHUB_EMPTY_REPOSITORY from
// the Git Database endpoints and GITHUB_NOT_FOUND from branches and
// contents.

// GitHub's most changed files in one comparison
const COMPARE_FILES_LIMIT = 300;
const COMPARE_PAGE_SIZE = 100;

function repoPath(owner, repo) {
  return "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo);
}

// Encodes each segment of a path in the repository, or of a ref, keeping
// the slashes between them
function segments(path) {
  return String(path)
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
}

// "heads/main", "refs/heads/main" -> "heads/main"
function shortRef(ref) {
  return String(ref).replace(/^refs\//, "");
}

// Signed in as the person: { id, login, ... }
async function getAuthenticatedUser(userToken, { signal } = {}) {
  return request("GET", "/user", { token: userToken, signal });
}

// The installations of the App the person can see
async function listUserInstallations(userToken, { signal } = {}) {
  return paginate(
    "/user/installations",
    { token: userToken, signal },
    (data) => data.installations
  );
}

// The repositories one of those installations lets the App see
async function listInstallationRepositories(
  userToken,
  installationId,
  { signal } = {}
) {
  return paginate(
    "/user/installations/" +
      encodeURIComponent(installationId) +
      "/repositories",
    { token: userToken, signal },
    (data) => data.repositories
  );
}

// Any GitHub account by its ID, which survives a change of login:
// { id, login, ... }
async function getUserById(token, id, { signal } = {}) {
  return request("GET", "/user/" + encodeURIComponent(id), { token, signal });
}

// What a person may do in a repository: { permission, role_name, user:
// { permissions: { push, ... } } }. permission is the legacy role (admin,
// write, read or none). The App's Metadata read permission is enough.
async function getCollaboratorPermission(
  token,
  owner,
  repo,
  username,
  { signal } = {}
) {
  return request(
    "GET",
    repoPath(owner, repo) +
      "/collaborators/" +
      encodeURIComponent(username) +
      "/permission",
    { token, signal }
  );
}

async function getRepository(token, owner, repo, { signal } = {}) {
  return request("GET", repoPath(owner, repo), { token, signal });
}

// By its ID, which survives renames and transfers
async function getRepositoryById(token, id, { signal } = {}) {
  return request("GET", "/repositories/" + encodeURIComponent(id), {
    token,
    signal,
  });
}

// The branch's tip: { name, sha, tree_sha }
async function getBranch(token, owner, repo, branch, { signal } = {}) {
  const data = await request(
    "GET",
    repoPath(owner, repo) + "/branches/" + segments(branch),
    { token, signal }
  );
  return {
    name: data.name,
    sha: data.commit.sha,
    tree_sha: data.commit.commit.tree.sha,
  };
}

// { sha, truncated, tree: [{ path, mode, type, sha, size }] }. GitHub cuts a
// recursive listing off past 100,000 entries or 7 MB and says so in
// truncated.
async function getTree(token, owner, repo, treeSha, options = {}) {
  const { recursive, signal } = options;
  const data = await request(
    "GET",
    repoPath(owner, repo) + "/git/trees/" + encodeURIComponent(treeSha),
    { token, signal, query: recursive ? { recursive: 1 } : undefined }
  );
  return {
    sha: data.sha,
    truncated: !!data.truncated,
    tree: data.tree || [],
  };
}

// A blob's bytes as a Buffer (up to 100 MB)
async function getBlob(token, owner, repo, sha, { signal } = {}) {
  return request(
    "GET",
    repoPath(owner, repo) + "/git/blobs/" + encodeURIComponent(sha),
    { token, signal, accept: "application/vnd.github.raw+json", buffer: true }
  );
}

// Compares two commits: { status, ahead_by, behind_by, total_commits, files,
// files_truncated }. status is "ahead", "behind", "diverged" or "identical";
// files [{ filename, status, previous_filename, sha }]. GitHub lists at most
// 300 changed files and can't page through more, so files_truncated says
// when the list may be incomplete and the caller should compare trees
// instead. A base GitHub doesn't know (after a force push) is
// GITHUB_NOT_FOUND.
async function compareCommits(token, owner, repo, base, head, options = {}) {
  const { signal } = options;
  const url =
    repoPath(owner, repo) +
    "/compare/" +
    encodeURIComponent(base) +
    "..." +
    encodeURIComponent(head);
  let data;
  let found = [];

  // The file list is paged, 100 to a page, up to GitHub's 300
  for (let page = 1; page <= COMPARE_FILES_LIMIT / COMPARE_PAGE_SIZE; page++) {
    const result = await request("GET", url, {
      token,
      signal,
      query: { per_page: COMPARE_PAGE_SIZE, page },
    });
    if (!data) data = result;
    const batch = result.files || [];
    found = found.concat(batch);
    if (
      batch.length < COMPARE_PAGE_SIZE ||
      found.length >= COMPARE_FILES_LIMIT
    ) {
      break;
    }
  }

  const files = found.map((file) => ({
    filename: file.filename,
    status: file.status,
    previous_filename: file.previous_filename,
    sha: file.sha,
  }));
  return {
    status: data.status,
    ahead_by: data.ahead_by,
    behind_by: data.behind_by,
    total_commits: data.total_commits,
    files,
    files_truncated: files.length >= COMPARE_FILES_LIMIT,
  };
}

// Uploads bytes as a blob: resolves to its sha
async function createBlob(token, owner, repo, contents, { signal } = {}) {
  const data = await request("POST", repoPath(owner, repo) + "/git/blobs", {
    token,
    signal,
    body: {
      content: Buffer.from(contents).toString("base64"),
      encoding: "base64",
    },
  });
  return data.sha;
}

// tree: [{ path, mode, type, sha }] (sha null deletes the path from
// base_tree). Resolves to { sha, truncated, tree }.
async function createTree(token, owner, repo, options = {}) {
  const { base_tree, tree, signal } = options;
  const body = { tree };
  if (base_tree) body.base_tree = base_tree;
  return request("POST", repoPath(owner, repo) + "/git/trees", {
    token,
    signal,
    body,
  });
}

// Resolves to the commit: { sha, tree, parents, ... }
async function createCommit(token, owner, repo, options = {}) {
  const { message, tree, parents, signal } = options;
  return request("POST", repoPath(owner, repo) + "/git/commits", {
    token,
    signal,
    body: { message, tree, parents },
  });
}

// ref like "heads/main". Resolves to { ref, sha }.
async function getRef(token, owner, repo, ref, { signal } = {}) {
  const data = await request(
    "GET",
    repoPath(owner, repo) + "/git/ref/" + segments(shortRef(ref)),
    { token, signal }
  );
  return { ref: data.ref, sha: data.object.sha };
}

// Moves ref to sha. Without force, a sha that isn't a fast-forward is
// GITHUB_UNPROCESSABLE (422): another commit landed first.
async function updateRef(token, owner, repo, ref, sha, options = {}) {
  const { force = false, signal } = options;
  const data = await request(
    "PATCH",
    repoPath(owner, repo) + "/git/refs/" + segments(shortRef(ref)),
    { token, signal, body: { sha, force: !!force } }
  );
  return { ref: data.ref, sha: data.object.sha };
}

async function createRef(token, owner, repo, ref, sha, { signal } = {}) {
  const data = await request("POST", repoPath(owner, repo) + "/git/refs", {
    token,
    signal,
    body: { ref: "refs/" + shortRef(ref), sha },
  });
  return { ref: data.ref, sha: data.object.sha };
}

// A file's metadata and base64 contents (up to 1 MB), or a folder's listing
// as an array
async function getContents(token, owner, repo, path, options = {}) {
  const { ref, signal } = options;
  return request("GET", repoPath(owner, repo) + "/contents/" + segments(path), {
    token,
    signal,
    query: ref ? { ref } : undefined,
  });
}

// Creates or replaces one file as one commit. sha is the file's current
// blob sha, required to replace it: a stale one is GITHUB_CONFLICT.
// Resolves to { content, commit }.
async function putContents(token, owner, repo, path, options = {}) {
  const { message, contents, sha, branch, signal } = options;
  const body = {
    message,
    content: Buffer.from(contents).toString("base64"),
  };
  if (sha) body.sha = sha;
  if (branch) body.branch = branch;
  return request("PUT", repoPath(owner, repo) + "/contents/" + segments(path), {
    token,
    signal,
    body,
  });
}

// Deletes one file as one commit. Resolves to { content: null, commit }.
async function deleteContents(token, owner, repo, path, options = {}) {
  const { message, sha, branch, signal } = options;
  const body = { message, sha };
  if (branch) body.branch = branch;
  return request(
    "DELETE",
    repoPath(owner, repo) + "/contents/" + segments(path),
    { token, signal, body }
  );
}

module.exports = {
  CODES,
  request,
  send,
  paginate,
  installationToken: tokens.installationToken,
  forgetInstallationToken: tokens.forget,
  exchangeCode: tokens.exchangeCode,
  refreshUserToken: tokens.refreshUserToken,
  getAuthenticatedUser,
  listUserInstallations,
  listInstallationRepositories,
  getUserById,
  getCollaboratorPermission,
  getRepository,
  getRepositoryById,
  getBranch,
  getTree,
  getBlob,
  compareCommits,
  createBlob,
  createTree,
  createCommit,
  getRef,
  updateRef,
  createRef,
  getContents,
  putContents,
  deleteContents,
};
