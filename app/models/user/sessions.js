var client = require("models/client");
var key = require("./key");

// Where connect-redis stores a dashboard session (dashboard/util/session),
// its default prefix
var SESSION_PREFIX = "sess:";

// Longer than a session lives in Redis (30 days, MAX_AGE_MS in
// dashboard/util/session), so the index outlives every session in it. Each
// log-in moves the expiry on, and an index nobody logs in to again expires
// with the last of its sessions.
var INDEX_TTL_SECONDS = 60 * 60 * 24 * 31;

// Remembers that a session belongs to this person, so it can be ended from
// another session (endSessions). Called when a session signs in.
async function addSession(uid, sessionID) {
  if (!uid || !sessionID) return;

  await client
    .multi()
    .sAdd(key.sessions(uid), sessionID)
    .expire(key.sessions(uid), INDEX_TTL_SECONDS)
    .exec();
}

// Called when a session signs out
async function removeSession(uid, sessionID) {
  if (!uid || !sessionID) return;

  await client.sRem(key.sessions(uid), sessionID);
}

// Signs this person out of every dashboard session but `except`, the one
// making the change. Deleting a session's key signs it out on every
// container: the shared client caches sess: keys (models/redis-cache), and
// Redis tells every connection tracking a key when it is deleted. IDs whose
// session has already expired are dropped from the index with the rest.
// Sessions which signed in before the index existed aren't in it, and age
// out within 30 days. Resolves with how many IDs were removed.
async function endSessions(uid, options) {
  var except = options && options.except;

  if (!uid) throw new Error("endSessions needs a uid");

  var sessionIDs = (await client.sMembers(key.sessions(uid))).filter(
    function (sessionID) {
      return sessionID !== except;
    }
  );

  if (!sessionIDs.length) return 0;

  await client
    .multi()
    .del(
      sessionIDs.map(function (sessionID) {
        return SESSION_PREFIX + sessionID;
      })
    )
    .sRem(key.sessions(uid), sessionIDs)
    .exec();

  return sessionIDs.length;
}

module.exports = {
  SESSION_PREFIX: SESSION_PREFIX,
  addSession: addSession,
  removeSession: removeSession,
  endSessions: endSessions,
};
