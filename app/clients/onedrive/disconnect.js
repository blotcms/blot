const database = require("./database");
const Blog = require("../../models/blog");
const debug = require("debug")("blot:clients:onedrive:disconnect");
const seize = require("../../sync/seize");
const placeholders = require("../util/placeholders");
const subscriptions = require("./subscriptions");

// The account is dropped under the blog's folder lock, taken from any sync or
// setup still running (sync/seize.js): that sync is stopped, its requests to
// OneDrive are cut off, and it writes nothing to the account or the folder
// afterwards. Microsoft has no way to revoke a consumer token from here, so
// the refresh token is simply forgotten.
module.exports = async function disconnect(blogID) {
  await seize(blogID, () => remove(blogID), { reason: "disconnect" });

  // Their bytes are only in OneDrive, which Blot can no longer reach. Once
  // seize has released the lock: removeAtDisconnect syncs each removal, so it
  // takes the lock itself.
  await placeholders.removeAtDisconnect(blogID);
};

async function remove(blogID) {
  let account = null;

  // An unreadable account must not stop the disconnect
  try {
    account = await database.get(blogID);
  } catch (err) {
    debug("loading account", err);
  }

  // Before the account is dropped: deleting the subscription needs its token,
  // and release leaves this site out when it counts the sites still on the
  // account. Best effort: the hourly job renews or recreates subscriptions.
  if (account && account.account_id) {
    try {
      await subscriptions.release(blogID, account.account_id);
    } catch (err) {
      debug("releasing subscription", err);
    }
  }

  debug("resetting client setting");
  await Blog.set(blogID, { client: "" });

  debug("dropping blog from database");
  await database.drop(blogID);
  await require("./sync/retry")
    .drop(blogID)
    .catch((failure) =>
      console.log("OneDrive: dropping retries failed", failure.message)
    );
  await require("../util/remoteHashes")("onedrive")
    .drop(blogID)
    .catch((failure) =>
      console.log("OneDrive: dropping hashes failed", failure.message)
    );
}
