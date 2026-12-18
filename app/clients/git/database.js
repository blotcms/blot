const database = {};
const client = require("../../models/client");
const debug = require("debug")("blot:clients:git:database");

// I picked v4 from 5 possible versions
// because it said random next to its name?
const { randomUUID: uuid } = require("crypto");

function tokenKey(user_id) {
  return "user:" + user_id + ":git:token";
}

function statusKey(user_id) {
  return "user:" + user_id + ":git:status";
}

// The commit whose changes Blot has applied to the blog's entries: the next
// sync diffs from it. Under blog:<id>: so deleting the blog removes it, and
// disconnecting removes it too.
function appliedKey(blogID) {
  return "blog:" + blogID + ":git:applied";
}

// The paths in the repository which the last sync could not write into the
// folder (served/materialize.js), as a set: the next sync tries them again.
// Under blog:<id>: so deleting the blog removes it, and removing the applied
// commit removes it too.
function retryKey(blogID) {
  return "blog:" + blogID + ":git:retry";
}

// Set while a repository is being set up for the blog (create.js), so the
// dashboard shows the setup's progress rather than the create page before the
// store has the repository. It expires soon by itself, and the running setup
// renews it (refreshCreating) every CREATING_REFRESH_MS, so a setup cut off by
// a crash or a deploy leaves the blog "in progress" for at most the TTL.
function creatingKey(blogID) {
  return "blog:" + blogID + ":git:creating";
}

// Why the blog's last setup failed, for the create page to show. It expires
// by itself, and the next setup or a disconnect clears it.
function failedKey(blogID) {
  return "blog:" + blogID + ":git:failed";
}

// When the owner first fetched the blog's repository (a clone or a pull) and
// first pushed to it, for the dashboard's setup steps. Once there has been a
// push the page shows just the details for connecting another computer.
// Under blog:<id>: so deleting the blog removes them, and disconnecting
// removes them too.
function clonedKey(blogID) {
  return "blog:" + blogID + ":git:cloned";
}

function pushedKey(blogID) {
  return "blog:" + blogID + ":git:pushed";
}

const CREATING_TTL_SECONDS = 2 * 60;
const FAILED_TTL_SECONDS = 60 * 60;
const CREATING_REFRESH_MS = 30 * 1000;

function generateToken() {
  return uuid().replace(/-/g, "");
}

async function createToken(user_id) {
  const new_token = generateToken();

  debug("User:", user_id, "Creating token if none exists");

  let created = await client.setNX(tokenKey(user_id), new_token);

  // Preserve legacy setnx callback semantics (1: created, 0: existed)
  if (typeof created === "boolean") created = created ? 1 : 0;

  return created;
}

async function refreshToken(user_id) {
  const new_token = generateToken();

  debug("User:", user_id, "Refreshing token");

  await client.set(tokenKey(user_id), new_token);

  debug("User:", user_id, "Set token successfully");

  return new_token;
}

async function checkToken(user_id, token) {
  debug("User:", user_id, "Checking token");

  const valid_token = await getToken(user_id);

  return token === valid_token;
}

async function flush(user_id) {
  debug("User:", user_id, "Getting token");

  await client.del(tokenKey(user_id));

  debug("User:", user_id, "Flushed token");
}

async function getToken(user_id) {
  debug("User:", user_id, "Getting token");

  return await client.get(tokenKey(user_id));
}

async function setStatus(blogID, status) {
  return await client.set(statusKey(blogID), status);
}

async function getStatus(blogID) {
  return await client.get(statusKey(blogID));
}

async function removeStatus(blogID) {
  return await client.del(statusKey(blogID));
}

async function setCreating(blogID) {
  await client.set(creatingKey(blogID), String(Date.now()), {
    EX: CREATING_TTL_SECONDS,
  });
}

// Renews the mark only while it is there (XX): a renewal that lands after the
// setup cleared it does not bring it back
async function refreshCreating(blogID) {
  await client.set(creatingKey(blogID), String(Date.now()), {
    EX: CREATING_TTL_SECONDS,
    XX: true,
  });
}

async function isCreating(blogID) {
  return !!(await client.get(creatingKey(blogID)));
}

async function clearCreating(blogID) {
  await client.del(creatingKey(blogID));
}

async function setFailed(blogID, reason) {
  await client.set(failedKey(blogID), reason, { EX: FAILED_TTL_SECONDS });
}

async function getFailed(blogID) {
  return (await client.get(failedKey(blogID))) || null;
}

async function clearFailed(blogID) {
  await client.del(failedKey(blogID));
}

async function getApplied(blogID) {
  return (await client.get(appliedKey(blogID))) || null;
}

async function setApplied(blogID, commit) {
  await client.set(appliedKey(blogID), commit);
}

// Sets the commit only if there is none yet. Resolves to true if it did.
async function setAppliedIfMissing(blogID, commit) {
  const created = await client.setNX(appliedKey(blogID), commit);
  return !!created;
}

// Moves the commit from one value to the next, unless something else has
// moved it since. Blot's own commit does this while a sync may be applying a
// push, and a plain read then write could set it back over the sync's newer
// value, so this is the one compare-then-set that is a script. Resolves to
// true if it moved.
async function advanceApplied(blogID, from, to) {
  const moved = await client.eval(
    "if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('SET', KEYS[1], ARGV[2]) return 1 end return 0",
    { keys: [appliedKey(blogID)], arguments: [from, to] }
  );
  return moved === 1;
}

// The paths still to write go with the commit they were missing from, so
// both go together
async function removeApplied(blogID) {
  await client.del([appliedKey(blogID), retryKey(blogID)]);
}

async function getRetry(blogID) {
  return (await client.sMembers(retryKey(blogID))) || [];
}

// Adds paths to those to try again
async function addRetry(blogID, paths) {
  if (paths.length) await client.sAdd(retryKey(blogID), paths);
}

// Replaces the paths to try again with `paths`, which may be empty
async function setRetry(blogID, paths) {
  const multi = client.multi().del(retryKey(blogID));
  if (paths.length) multi.sAdd(retryKey(blogID), paths);
  await multi.exec();
}

// Resolves to true the first time it is called for the blog
async function markCloned(blogID) {
  return !!(await client.setNX(clonedKey(blogID), String(Date.now())));
}

async function markPushed(blogID) {
  return !!(await client.setNX(pushedKey(blogID), String(Date.now())));
}

// Resolves to { cloned, pushed }. A push counts as a clone: the owner may have
// pushed from a repository they made themselves.
async function getProgress(blogID) {
  const [cloned, pushed] = await client.mGet([
    clonedKey(blogID),
    pushedKey(blogID),
  ]);

  return { cloned: !!(cloned || pushed), pushed: !!pushed };
}

async function clearProgress(blogID) {
  await client.del([clonedKey(blogID), pushedKey(blogID)]);
}

database.createToken = createToken;
database.checkToken = checkToken;
database.getToken = getToken;

database.flush = flush;
database.refreshToken = refreshToken;

database.setStatus = setStatus;
database.getStatus = getStatus;
database.removeStatus = removeStatus;
database.setCreating = setCreating;
database.refreshCreating = refreshCreating;
database.isCreating = isCreating;
database.clearCreating = clearCreating;
database.creatingKey = creatingKey;
database.CREATING_TTL_SECONDS = CREATING_TTL_SECONDS;
database.CREATING_REFRESH_MS = CREATING_REFRESH_MS;
database.setFailed = setFailed;
database.getFailed = getFailed;
database.clearFailed = clearFailed;
database.failedKey = failedKey;
database.FAILED_TTL_SECONDS = FAILED_TTL_SECONDS;

database.markCloned = markCloned;
database.markPushed = markPushed;
database.getProgress = getProgress;
database.clearProgress = clearProgress;
database.pushedKey = pushedKey;

database.getApplied = getApplied;
database.setApplied = setApplied;
database.setAppliedIfMissing = setAppliedIfMissing;
database.advanceApplied = advanceApplied;
database.removeApplied = removeApplied;
database.getRetry = getRetry;
database.setRetry = setRetry;
database.addRetry = addRetry;

module.exports = database;
