// Someone has given the right password (or used a one-time link) for an
// account with two-factor authentication, but not yet a code. The session
// remembers who, and where to go afterwards, for ten minutes.
const TTL_MS = 10 * 60 * 1000;

const regenerateSession = require("dashboard/util/regenerate-session");
const KEEP = require("./authenticate").KEEP;

module.exports = {
  set: async function (req, uid, then) {
    // On a new session ID, signed out until the code is checked, so neither
    // an older session nor one whose ID someone else planted can skip or
    // take over the second step
    await regenerateSession(req, KEEP);

    req.session.pendingTotp = { uid: uid, then: then, createdAt: Date.now() };
  },

  get: function (req) {
    const pending = req.session && req.session.pendingTotp;

    if (!pending) return null;

    if (Date.now() - pending.createdAt > TTL_MS) {
      delete req.session.pendingTotp;
      return null;
    }

    return pending;
  },

  clear: function (req) {
    delete req.session.pendingTotp;
  },
};
