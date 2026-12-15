const api = require("../api");
const database = require("../database");

// The repositories a person can pick while connecting a site, read with
// their user token from every installation of the App they can see, and the
// folders in one of them. Setup only: syncing uses installation tokens.

// How many folders the picker lists for one repository
const MAX_FOLDERS = 300;

// A user token this close to expiring is renewed first
const RENEW_MARGIN_MS = 60 * 1000;

// Returns the pending connection (req.session.github) with a user token
// that works: the one it has, or one renewed with its refresh token, which
// is saved on it. Throws GITHUB_SIGNED_OUT when there is none and none can
// be had; the caller sends the person back to sign in.
async function freshToken(pending, { now = Date.now() } = {}) {
  if (!pending || !pending.user_token) throw signedOut();

  const expires = pending.user_token_expires_at;

  if (!expires || expires - RENEW_MARGIN_MS > now) return pending.user_token;

  if (
    !pending.refresh_token ||
    (pending.refresh_token_expires_at && pending.refresh_token_expires_at < now)
  ) {
    throw signedOut();
  }

  let renewed;

  try {
    renewed = await api.refreshUserToken(pending.refresh_token);
  } catch (err) {
    throw signedOut();
  }

  pending.user_token = renewed.access_token;
  pending.user_token_expires_at = renewed.expires_at;
  pending.refresh_token = renewed.refresh_token;
  pending.refresh_token_expires_at = renewed.refresh_token_expires_at;

  return pending.user_token;
}

function signedOut() {
  const err = new Error("Signed out of GitHub");
  err.code = "GITHUB_SIGNED_OUT";
  return err;
}

// [{ installation_id, account, repositories: [{ id, name, owner,
// full_name, private, default_branch }] }], an account being the person or
// organization that installed the App. Only repositories the person can
// push to: Blot writes with the App's own token, so a read-only
// collaborator choosing one could change files they can't change on GitHub.
async function listRepositories(userToken) {
  const installations = await api.listUserInstallations(userToken);
  const groups = [];

  for (const installation of installations) {
    const repositories = await api.listInstallationRepositories(
      userToken,
      installation.id
    );

    groups.push({
      installation_id: installation.id,
      account: installation.account ? installation.account.login : "",
      repositories: repositories
        .filter(
          (repository) =>
            repository.permissions && repository.permissions.push === true
        )
        .map((repository) => ({
          id: repository.id,
          name: repository.name,
          owner: repository.owner ? repository.owner.login : "",
          full_name: repository.full_name,
          private: !!repository.private,
          default_branch: repository.default_branch,
        }))
        .sort((a, b) => a.full_name.localeCompare(b.full_name)),
    });
  }

  return groups.sort((a, b) => a.account.localeCompare(b.account));
}

// The repository with this ID among the groups, with its installation_id,
// or null
function findRepository(groups, repoId) {
  for (const group of groups) {
    const found = group.repositories.find((r) => r.id === Number(repoId));
    if (found) return { ...found, installation_id: group.installation_id };
  }
  return null;
}

// The folders of a repository's default branch for the picker's second
// step: [{ n, path, taken }] sorted, at most MAX_FOLDERS, with taken set for
// those another site uses or overlaps (shown, but not choosable). An empty
// repository has none.
async function listFolders(blogID, repository) {
  const token = await api.installationToken(repository.installation_id);
  const owner = repository.owner;
  let tip;

  try {
    tip = await api.getBranch(
      token,
      owner,
      repository.name,
      repository.default_branch
    );
  } catch (err) {
    if (err.code === "GITHUB_NOT_FOUND") tip = null;
    else throw err;
  }

  const claims = (await database.listBlogsByRepo(repository.id)).filter(
    (claim) => String(claim.blogID) !== String(blogID)
  );
  const taken = (path) =>
    claims.some((claim) => database.overlaps(claim.path, path));

  let paths = [];

  if (tip) {
    const tree = await api.getTree(
      token,
      owner,
      repository.name,
      tip.tree_sha,
      {
        recursive: true,
      }
    );
    paths = tree.tree
      .filter((entry) => entry.type === "tree")
      .map((entry) => entry.path)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, MAX_FOLDERS);
  }

  return {
    // Whether any site has a folder here, which leaves none for the whole
    // repository
    wholeTaken: claims.length > 0,
    folders: paths.map((path, n) => ({ n, path, taken: taken(path) })),
  };
}

module.exports = { freshToken, listRepositories, findRepository, listFolders };
module.exports.MAX_FOLDERS = MAX_FOLDERS;
