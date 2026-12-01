const LOCK_ERROR_MESSAGE = "Failed to acquire folder lock";
const LOCK_RETRY_AFTER_SECONDS = 10;

// How a request takes the folder lock. The build queue's worker gives the lock
// up soon after it is asked (sync/buildQueue.js), once the builds it has
// started finish, and a bookmark screenshot can take 10-18 s, so a request
// waits for that rather than answering 423. The waits double from
// minTimeout: 0.75 + 1.5 + 3 + 6 + 12 = 23 s for an upload, whose macserver
// request times out at 60 s (httpClient/upload.js). The macserver's mkdir
// and delete requests time out at 10 s (the default of
// rateLimitedFetchWithRetriesAndTimeout.js), so they wait 1 + 2 + 4 = 7 s.
// buildQueued is false because the macserver sends its next request as soon
// as this one is answered: building the queued paths before releasing the
// lock would make that request find it held. The worker builds them next.
const UPLOAD_LOCK = {
  buildQueued: false,
  retries: { retries: 5, minTimeout: 750 },
};
const QUICK_LOCK = {
  buildQueued: false,
  retries: { retries: 3, minTimeout: 1000 },
};

const isSyncLockError = (err) =>
  Boolean(err && err.message === LOCK_ERROR_MESSAGE);

// Why seize() (sync/seize.js) stopped this request: the reason on an aborted
// holder's error (code ECANCELED), or on the cause of a lock it refused while
// it waited. Null for anything else.
const seizeReason = (err) => {
  if (!err) return null;
  if (err.code === "ECANCELED" && err.reason) return err.reason;
  if (isSyncLockError(err) && err.cause && err.cause.reason)
    return err.cause.reason;
  return null;
};

// A lock refused, or a request stopped, so the blog could be disconnected:
// the change will never apply, so the macserver is told so for good (410, as
// loadAccount says for a blog no longer on iCloud) rather than to retry.
// Any other lock failure, or a stop for another reason, is a 423 it retries.
const handleSyncLockError = ({ err, res, blogID, action }) => {
  const reason = seizeReason(err);

  if (!isSyncLockError(err) && !reason) {
    return false;
  }

  console.warn("[ICLOUD SYNC LOCK]", {
    action,
    blogID,
    reason,
    error: {
      message: err.message,
      stack: err.stack,
    },
  });

  if (!res.headersSent) {
    if (reason === "disconnect") {
      res.status(410).send("Blog is being disconnected from iCloud");
    } else {
      res.set("Retry-After", String(LOCK_RETRY_AFTER_SECONDS));
      res.status(423).send("Folder is locked by another sync; retry later");
    }
  }

  return true;
};

module.exports = {
  UPLOAD_LOCK,
  QUICK_LOCK,
  handleSyncLockError,
  isSyncLockError,
  seizeReason,
};
