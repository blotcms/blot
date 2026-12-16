// Moves the request's session to a new ID and removes the old one from the
// store, so a session ID chosen or seen by someone else stops working. A blog
// on a subdomain can set a session cookie for blot.im, so without this a
// session ID planted before log-in would be signed in afterwards too.
//
// Only the fields named in `keep` carry over to the new session; pass ALL to
// keep every field, for a session that is already signed in. express-session
// saves the new session at the end of the request, before the response goes.
const ALL = "all";

async function regenerateSession(req, keep) {
  const old = req.session;

  // Session's own properties, apart from cookie, are the stored fields
  const names =
    keep === ALL
      ? Object.keys(old).filter((name) => name !== "cookie")
      : keep || [];

  const kept = {};

  for (const name of names) if (old[name] !== undefined) kept[name] = old[name];

  await new Promise((resolve, reject) =>
    old.regenerate((err) => (err ? reject(err) : resolve()))
  );

  Object.assign(req.session, kept);
}

module.exports = regenerateSession;
module.exports.ALL = ALL;
