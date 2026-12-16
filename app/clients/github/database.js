const redis = require("../../models/client");

// The GitHub client's saved state: one record per site and three indexes.
//
// blog:<id>:github (hash): the site's record, MODEL below. It holds the
//   person's user token and refresh token, which are only used while setting
//   up and are never logged. Syncs use installation tokens (api/tokens.js),
//   which are never stored.
//
// clients:github:repo:<repo_id> (hash): blogID -> the site's folder in the
//   repository ("" for all of it). The push webhook reads it to find the
//   sites a push concerns; claim() reads it to refuse overlapping folders.
// clients:github:installation:<installation_id> (set): blogIDs, for when the
//   App is uninstalled or suspended.
// clients:github:user:<github_user_id> (set): blogIDs, for revoked sign-ins
//   and connecting another site without signing in again.
//
// set() keeps all three in step with the record. claim() is how a site takes
// a folder: it checks for overlaps under a short per-repository lock.

const MODEL = {
  // The installation of the App that can see the repository
  installation_id: "number",

  // The person who signed in with GitHub while setting up
  github_user_id: "number",
  github_login: "string",

  // Their OAuth tokens and expiry (ms epochs, 0 when they don't expire).
  // Setup only: never used to sync.
  user_token: "string",
  user_token_expires_at: "number",
  refresh_token: "string",
  refresh_token_expires_at: "number",

  // The repository, by name for links and API paths and by ID, which
  // survives renames and transfers
  owner: "string",
  repo: "string",
  repo_id: "number",

  // Its default branch, read again when GitHub says it changed
  branch: "string",

  // The site's folder in the repository: "" for all of it, otherwise a
  // path with no leading or trailing slash
  path: "string",

  // The commit the site's folder was last synced to
  last_commit_sha: "string",

  // ms epoch of the last successful sync
  last_sync: "number",

  // ms epoch at which the first transfer began, 0 when the site isn't being
  // set up (setup/transfer.js)
  preparing: "number",

  // ms epoch at which the person was asked whether to keep the files on
  // GitHub or on Blot, because both sides have some; 0 when not waiting
  choosing: "number",

  // What is wrong, for getHealth, and since when (ms epoch). Empty and 0
  // when healthy.
  error: "string",
  error_since: "number",
};

// How long a repository's claim lock lives, and how long claim() waits for it
const LOCK_TTL_MS = 5000;
const LOCK_WAIT_MS = 3000;
const LOCK_RETRY_MS = 50;

function recordKey(blogID) {
  return "blog:" + blogID + ":github";
}

function repoKey(repoId) {
  return "clients:github:repo:" + repoId;
}

function installationKey(installationId) {
  return "clients:github:installation:" + installationId;
}

function userKey(githubUserId) {
  return "clients:github:user:" + githubUserId;
}

function lockKey(repoId) {
  return "clients:github:repo:" + repoId + ":lock";
}

// The site's record, or null. Missing fields get a typed default.
async function get(blogID) {
  const record = await redis.hGetAll(recordKey(blogID));

  if (!record || !Object.keys(record).length) return null;

  for (const field in MODEL) {
    if (MODEL[field] === "number") {
      const n = parseInt(record[field], 10);
      record[field] = isFinite(n) ? n : 0;
    } else if (record[field] === undefined || record[field] === null) {
      record[field] = "";
    }
  }

  return record;
}

// Saves changes to the record, keeping the indexes in step. A field set to
// null, undefined, "" or 0 is removed. Set repo_id and path with claim(),
// which checks the folder is free; set() files whatever it is given.
async function set(blogID, changes) {
  const previous = (await get(blogID)) || {};
  const next = Object.assign({}, previous, changes);

  if (changes.path !== undefined && changes.path !== null) {
    next.path = normalize(changes.path);
  }

  const multi = redis.multi();
  const write = {};
  const remove = [];

  for (const field in changes) {
    if (!(field in MODEL)) throw new Error("Unknown GitHub field: " + field);
    const value = field === "path" ? next.path : changes[field];
    if (empty(value)) remove.push(field);
    else write[field] = String(value);
  }

  if (Object.keys(write).length) multi.hSet(recordKey(blogID), write);
  if (remove.length) multi.hDel(recordKey(blogID), remove);

  // A healthy record carries no stale since
  if (
    "error" in changes &&
    empty(changes.error) &&
    !("error_since" in changes)
  ) {
    multi.hDel(recordKey(blogID), "error_since");
  }

  indexRepo(multi, blogID, previous, next);
  indexSet(
    multi,
    blogID,
    previous.installation_id,
    next.installation_id,
    installationKey
  );
  indexSet(
    multi,
    blogID,
    previous.github_user_id,
    next.github_user_id,
    userKey
  );

  await multi.exec();
}

function indexRepo(multi, blogID, previous, next) {
  if (previous.repo_id && previous.repo_id !== Number(next.repo_id)) {
    multi.hDel(repoKey(previous.repo_id), String(blogID));
  }
  if (!empty(next.repo_id)) {
    multi.hSet(repoKey(next.repo_id), String(blogID), next.path || "");
  }
}

function indexSet(multi, blogID, before, after, key) {
  if (before && before !== Number(after))
    multi.sRem(key(before), String(blogID));
  if (!empty(after)) multi.sAdd(key(after), String(blogID));
}

// Removes the record and every index entry for it
async function drop(blogID) {
  const record = await get(blogID);
  const multi = redis.multi();

  if (record && record.repo_id)
    multi.hDel(repoKey(record.repo_id), String(blogID));
  if (record && record.installation_id) {
    multi.sRem(installationKey(record.installation_id), String(blogID));
  }
  if (record && record.github_user_id) {
    multi.sRem(userKey(record.github_user_id), String(blogID));
  }
  multi.del(recordKey(blogID));

  await multi.exec();
}

// Gives the site the folder path in repository repoId, saving both in its
// record. Throws GITHUB_FOLDER_TAKEN (err.blogID and err.path name the other
// site and its folder) when another site's folder there overlaps it: the
// same folder, one inside the other, or either being the whole repository.
// Folders are compared without regard to case: GitHub tells Docs from docs,
// but Blot's folders don't.
//
// Two setups at once on one repository can't both pass the check: it runs
// under a short lock (SET NX PX) per repository.
async function claim(blogID, repoId, path) {
  blogID = String(blogID);
  repoId = Number(repoId);
  path = normalize(path);

  if (!repoId) throw new Error("claim needs a repository ID");

  const token = await lock(repoId);

  try {
    const claims = await redis.hGetAll(repoKey(repoId));
    const others = Object.keys(claims).filter((id) => id !== blogID);
    const overlapping = others.filter((id) => overlaps(claims[id], path));
    const stale = [];

    // An entry left behind by a site that has since moved on is no reason
    // to refuse: check each overlapping site still claims this repository
    for (const id of overlapping) {
      const current = await redis.hGet(recordKey(id), "repo_id");
      if (Number(current) !== repoId) {
        stale.push(id);
        continue;
      }
      const err = new Error(
        claims[id]
          ? "The folder " +
              claims[id] +
              " in this repository is used by another site"
          : "This repository is used by another site"
      );
      err.code = "GITHUB_FOLDER_TAKEN";
      err.blogID = id;
      err.path = claims[id];
      throw err;
    }

    const previous = await redis.hGet(recordKey(blogID), "repo_id");
    const multi = redis.multi();

    if (stale.length) multi.hDel(repoKey(repoId), stale);
    if (previous && Number(previous) !== repoId) {
      multi.hDel(repoKey(previous), blogID);
    }
    multi.hSet(repoKey(repoId), blogID, path);
    multi.hSet(recordKey(blogID), { repo_id: String(repoId), path });
    await multi.exec();
  } finally {
    await unlock(repoId, token);
  }

  return path;
}

// Gives up the site's folder: removes it from its repository's index and
// clears repo_id and path from its record
async function release(blogID) {
  const repoId = await redis.hGet(recordKey(blogID), "repo_id");
  const multi = redis.multi();
  if (repoId) multi.hDel(repoKey(repoId), String(blogID));
  multi.hDel(recordKey(blogID), ["repo_id", "path"]);
  await multi.exec();
}

// [{ blogID, path }] for each site on the repository
async function listBlogsByRepo(repoId) {
  const claims = await redis.hGetAll(repoKey(repoId));
  return Object.keys(claims)
    .sort()
    .map((blogID) => ({ blogID, path: claims[blogID] }));
}

// [blogID] for each site on the installation
async function listBlogsByInstallation(installationId) {
  return (await redis.sMembers(installationKey(installationId))).sort();
}

// [blogID] for each site set up by the GitHub user
async function listBlogsByUser(githubUserId) {
  return (await redis.sMembers(userKey(githubUserId))).sort();
}

// "/docs/posts/" -> "docs/posts", "/" -> "". Refuses ".." so a folder can't
// point outside the repository.
function normalize(path) {
  const parts = String(path || "")
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part && part !== ".");

  if (parts.includes("..")) throw new Error("Invalid folder: " + path);

  return parts.join("/");
}

// Whether two normalised folders in one repository overlap
function overlaps(a, b) {
  a = String(a || "").toLowerCase();
  b = String(b || "").toLowerCase();
  if (a === "" || b === "") return true;
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

async function lock(repoId) {
  const token = String(Date.now()) + Math.random();
  const deadline = Date.now() + LOCK_WAIT_MS;

  while (true) {
    const set = await redis.set(lockKey(repoId), token, {
      NX: true,
      PX: LOCK_TTL_MS,
    });
    if (set) return token;
    if (Date.now() > deadline) {
      const err = new Error("Another site is being set up on this repository");
      err.code = "GITHUB_REPO_BUSY";
      throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
  }
}

// Releases the lock if it is still ours. Not atomic, but a claim takes a few
// milliseconds against a five second lock, so the lock expiring between the
// GET and the DEL is not a real risk, and isn't worth a Lua script.
async function unlock(repoId, token) {
  if ((await redis.get(lockKey(repoId))) === token) {
    await redis.del(lockKey(repoId));
  }
}

function empty(value) {
  return value === undefined || value === null || value === "" || value === 0;
}

module.exports = {
  get,
  set,
  drop,
  claim,
  release,
  listBlogsByRepo,
  listBlogsByInstallation,
  listBlogsByUser,
  normalize,
  overlaps,
  MODEL,
  keys: {
    record: recordKey,
    repo: repoKey,
    installation: installationKey,
    user: userKey,
    lock: lockKey,
  },
};
