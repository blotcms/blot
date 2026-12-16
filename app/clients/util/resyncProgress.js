const folder = require("../../storage/folder");
const statusPath = require("./statusPath");

// The number of files (not directories) in a folder of the blog. Rejects if
// the folder doesn't exist.
async function countLocalFiles(blogID, path) {
  let total = 0;

  // eslint-disable-next-line no-unused-vars
  for await (const _ of folder.walk(blogID, path)) {
    total += 1;
  }

  return total;
}

// options.counted (default true): each message starts "(current/total)", which
// the dashboard shows as a count and a ring. A resync's walk is the work being
// done, so it counts; a regular sync's walk checks every file to find the few
// that changed, so it passes counted: false and sends plain messages, and the
// dashboard shows the sync's own transfer count (app/sync/progress.js).
function createProgress(total, publish, options = {}) {
  const counted = options.counted !== false;
  const progress = { current: 0, total };
  const prefix = () =>
    counted ? `(${progress.current}/${progress.total}) ` : "";
  const processed = new Set();

  // Add newly discovered remote-only work to total up front, before any of
  // it is processed - e.g. once per remote directory listing, for every
  // item in it with no local counterpart. Without this, total and current
  // grow together one item at a time (additional=true on publish below),
  // so the displayed percentage sits near 100% throughout a large batch of
  // new downloads instead of reflecting how much is actually left.
  progress.discover = function (count) {
    if (count) progress.total += count;
  };

  // `count` lets a caller that disposes of a whole directory in one action
  // (e.g. removing an orphaned local folder with a single fs.remove call)
  // advance current by the number of files that action accounted for,
  // rather than by 1 - otherwise current permanently lags total, which was
  // seeded by counting every file individually.
  function advance(path, additional, count) {
    if (processed.has(path)) return false;
    processed.add(path);

    if (additional) progress.total += count;
    progress.current = Math.min(progress.current + count, progress.total);
    return true;
  }

  // message is a verb from the vocabulary in statusPath.js ("Downloading"),
  // and reason, if there is one, is a short "(too large)" after the path.
  progress.publish = function (message, path, additional, count = 1, reason) {
    if (!advance(path, additional, count)) return;
    publish(
      `${prefix()}${message} ${statusPath(path)}${reason ? ` (${reason})` : ""}`
    );
  };

  // Advances current/total exactly like publish(), but only actually emits
  // a status at most once per intervalMs. Use this for high-volume, low-
  // value updates (e.g. one per unchanged file during a routine sync) -
  // publishing every one of them would push older, more useful activity out
  // of Blog.setStatus's capped history for no benefit, since the skipped
  // ones carry no information a viewer would act on. The message has no file
  // name ("Syncing"): the walk checks every unchanged file, and flashing each
  // name is noise. path only marks the file as processed.
  let lastThrottledPublish = 0;
  progress.publishThrottled = function (
    message,
    path,
    additional,
    count = 1,
    intervalMs = 2000
  ) {
    if (!advance(path, additional, count)) return;
    const now = Date.now();
    if (now - lastThrottledPublish < intervalMs) return;
    lastThrottledPublish = now;
    publish(`${prefix()}${message}`);
  };

  // A message between files ("Creating folder /Drafts", a failure) with
  // the count so far, so the status line keeps its progress bar for it
  progress.note = function (...parts) {
    publish(`${prefix()}${parts.join(" ")}`);
  };

  progress.finish = function (message) {
    progress.current = progress.total;
    publish(`${prefix()}${message}`);
  };

  return progress;
}

module.exports = { countLocalFiles, createProgress };
