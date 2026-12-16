const database = require("./database");
const health = require("../health");
const { issueFromAccount } = require("./util/classifyError");
const folderLock = require("../../sync/lock");

module.exports = async function getHealth(blogID) {
  const account = await database.get(blogID);
  const issue = issueFromAccount(account);
  if (issue) return health.error([issue]);

  // transfer_pending is true for the whole of every normal connect, so while
  // the blog's folder lock is held it is syncing, not an error. Once nothing
  // holds the lock a pending transfer is stuck.
  if (account && account.transfer_pending === true) {
    let held;
    try {
      held = (await folderLock.inspect(blogID)).held;
    } catch (e) {
      // Can't tell: assume it's still running rather than a false alarm
      held = true;
    }

    if (held) return health.syncing();
    return health.error([{ code: health.CODES.TRANSFER_INCOMPLETE }]);
  }

  return health.ok();
};
