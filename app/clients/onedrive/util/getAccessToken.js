const database = require("../database");
const oauth = require("./oauth");
const persistError = require("./persistError");
const { SOURCES } = require("./classifyError");
const guard = require("../../../storage/folder/guard");

const REFRESH_WITHIN_MS = 5 * 60 * 1000;

// A valid access token for the site's Microsoft account. Refreshes when it
// expires within 5 minutes (or with { force }, after Graph answered 401) and
// stores the rotated refresh token. Two processes may refresh at once: the
// refresh token they both used stays valid for a while, so that is harmless.
// A refresh Microsoft rejects (invalid_grant) persists error_code 401 and
// throws with status 401.
module.exports = async function getAccessToken(blogID, options = {}) {
  const { signal, force } = options;
  const account = await database.get(blogID);

  if (!account) {
    const err = new Error("No OneDrive account");
    err.code = "ONEDRIVE_NO_ACCOUNT";
    throw err;
  }

  if (
    !force &&
    account.access_token &&
    account.access_token_expires - Date.now() > REFRESH_WITHIN_MS
  ) {
    return account.access_token;
  }

  let tokens;

  try {
    tokens = await oauth.refresh(account.refresh_token);
  } catch (err) {
    if (err && err.code === "invalid_grant") err.status = 401;
    if (!(signal && signal.aborted)) {
      await persistError(blogID, err, SOURCES.AUTH);
    }
    throw err;
  }

  // Once a disconnect has stopped this sync, the account may be gone: don't
  // save into it
  guard.check(blogID);
  if (signal && signal.aborted) throw signal.reason;

  await database.set(blogID, {
    access_token: tokens.access_token,
    access_token_expires: Date.now() + tokens.expires_in * 1000,
    refresh_token: tokens.refresh_token || account.refresh_token,
  });

  return tokens.access_token;
};
