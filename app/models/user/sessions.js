const client = require("models/client");
const key = require("./key");

// A dashboard session records when it signed in (authenticatedAt, set by
// dashboard/log-in/authenticate and sign-up). Ending an account's sessions
// stores the time, and dashboard/util/load-user signs out every session
// which signed in before it. Sessions from before authenticatedAt existed
// count as signed in at 0, so the first endSessions ends them too.

// Signs the account out of every dashboard session. Pass the request making
// the change as `req` to keep its own session signed in.
async function endSessions(uid, options) {
  if (!uid) throw new Error("endSessions needs a uid");

  const req = options && options.req;
  const now = Date.now();

  await client.set(key.sessionsAfter(uid), String(now));

  if (req && req.session) req.session.authenticatedAt = now;
}

// When the account last ended its sessions, in ms, or 0 if it never has.
// Read on every signed-in dashboard request, so the shared client serves it
// from its client-side cache (models/redis-cache), which Redis invalidates on
// every container when endSessions writes it.
async function sessionsAfter(uid) {
  return Number(await client.get(key.sessionsAfter(uid))) || 0;
}

// Whether a signed-in session signed in before its account last ended its
// sessions, and must be signed out
async function sessionEnded(session) {
  if (!session || !session.uid) return false;

  return (session.authenticatedAt || 0) < (await sessionsAfter(session.uid));
}

module.exports = {
  endSessions: endSessions,
  sessionsAfter: sessionsAfter,
  sessionEnded: sessionEnded,
};
