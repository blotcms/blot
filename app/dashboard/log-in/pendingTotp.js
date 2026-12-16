// Someone has given the right password (or used a one-time link) for an
// account with two-factor authentication, but not yet a code. The session
// remembers who, and where to go afterwards, for ten minutes.
const TTL_MS = 10 * 60 * 1000;

module.exports = {
  set: function (req, uid, then) {
    // Signed out until the code is checked, so an older session can't skip
    // the second step
    delete req.session.uid;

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
