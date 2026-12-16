const clfdate = require("../../../helper/clfdate");
const database = require("../database");
const { followUps } = require("../sync");

// A push to the default branch of a repository the App is installed on:
// syncs the sites whose folders it may have changed.
//
// A site is touched when a path in the push's commits is inside its folder.
// Anything that leaves the commit list in doubt touches every site on the
// repository: a forced push, a branch just created, no commits listed, or
// more commits than GitHub lists (at most 20, with long file lists cut off).
// Pushes to other branches, and tags, are ignored, and so is a push to a
// branch other than the one the site saved.
//
// Before GitHub is answered (routes/site.js waits for this to resolve), each
// touched site gets a follow-up in Redis (followUps.arm) so that a process
// that dies before it has synced the push doesn't lose it, waiting at most
// ARM_TIMEOUT_MS for Redis. The syncs themselves start without being waited
// for: the handler resolves to { synced }, the promise of the syncs, which
// never rejects.

// GitHub wants an answer within ten seconds
const ARM_TIMEOUT_MS = 3000;

// GitHub lists at most this many commits in a push
const COMMITS_LISTED = 20;

function inFolder(path, folder) {
  if (!folder) return true;
  return path === folder || path.startsWith(folder + "/");
}

// Whether the push may have changed something inside the folder
function touches(payload, folder) {
  const commits = payload.commits;

  if (payload.forced || payload.created) return true;
  if (!Array.isArray(commits) || !commits.length) return true;
  if (commits.length >= COMMITS_LISTED) return true;
  if (payload.size > commits.length) return true;
  if (payload.distinct_size > commits.length) return true;

  return commits.some((commit) =>
    ["added", "modified", "removed"].some((kind) => {
      // A commit without its file lists: we can't tell
      if (!Array.isArray(commit[kind])) return true;
      return commit[kind].some((path) => inFolder(path, folder));
    })
  );
}

async function findSites(payload) {
  const repository = payload.repository || {};
  const found = await database.listBlogsByRepo(repository.id);
  const touched = [];

  for (const { blogID, path } of found) {
    const record = await database.get(blogID);
    if (!record || record.branch !== repository.default_branch) continue;
    if (touches(payload, path)) touched.push(blogID);
  }

  return touched;
}

// Resolves to [{ blogID, armed }] for the sites. Never rejects: a site whose
// follow-up couldn't be left is still synced, without the one behind it.
async function arm(blogIDs) {
  return Promise.all(
    blogIDs.map(async function (blogID) {
      let armed;
      try {
        armed = await followUps.arm(blogID);
      } catch (err) {
        console.error(
          clfdate(),
          "GitHub: failed to arm follow-up",
          blogID,
          err
        );
      }
      return { blogID, armed };
    })
  );
}

async function syncAll(sites) {
  await Promise.all(
    sites.map(async function ({ blogID, armed }) {
      try {
        await followUps.run(blogID, armed);
      } catch (err) {
        console.error(clfdate(), "GitHub: push sync error", blogID, err);
      }
    })
  );
}

module.exports = async function push(payload, { delivery } = {}) {
  const repository = payload.repository || {};

  console.log(
    clfdate(),
    "GitHub: push",
    "repo",
    repository.id,
    "ref",
    payload.ref,
    "after",
    payload.after,
    "delivery",
    delivery
  );

  if (!repository.id || !repository.default_branch) return;
  if (payload.ref !== "refs/heads/" + repository.default_branch) return;
  if (payload.deleted) return;

  const blogIDs = await findSites(payload);

  if (!blogIDs.length) return;

  const arming = arm(blogIDs);
  let timer;
  const timeout = new Promise(function (resolve) {
    timer = setTimeout(resolve, ARM_TIMEOUT_MS);
  });

  await Promise.race([arming, timeout]);
  clearTimeout(timer);

  async function synced() {
    try {
      await syncAll(await arming);
    } catch (err) {
      console.error(clfdate(), "GitHub: push error", err);
    }
  }

  return { synced: synced() };
};

module.exports.touches = touches;
module.exports.ARM_TIMEOUT_MS = ARM_TIMEOUT_MS;
