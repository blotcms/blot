// Turns a sync message, and the sync's progress if there is any, into what
// the dashboard shows for it: a state (synced, syncing, error), a label, and
// for counted work its text, count and progress (a percent, only once the
// total is known). Used by js/global-sync.js and js/sites-sync.js, and by
// the server (app/dashboard/util/sync-summary.js), so both read alike.
//
// progress is { phase: "syncing" | "building", done, total? }
// (app/sync/progress.js), or null. While there is some the state is always
// "syncing": between slices of a backlog the lock-holder says "Synced". Its
// count is "3 of 120", or "3 so far" while a transfer's total isn't known.
// With a count the text is only what is happening, "Syncing" for a transfer
// and "Building" for a build, so the pill reads "Building 37 of 512": the
// file changes too fast to read, and stays in the tooltip. A message with no
// count shows its verb and file name ("Removing x.md").

const PROGRESS = /^\((\d+)\/(\d+)\)\s*(.*)$/;

// A path in a message starts with a space, a slash and a name
// (clients/util/statusPath), so "A / B" is not one. This matches its
// folders: each part up to a slash, which may hold spaces but not the " /"
// which starts the next path ("Renamed /a/b.md -> /a/B.md").
const FOLDERS = / \/(?=[^\s/])(?:(?:[^/ ]| (?!\/))*\/)*/g;

// Each path in a message cut to its file's name, so the dashboard shows
// "Downloading Imagination.md" for "Downloading /Essays/Imagination.md",
// "Created Essays" for "Created /Essays/" and keeps any words after it:
// "Skipping notes.md (name too long)". The full message stays in the
// tooltip and the activity log.
function shorten(message) {
  return String(message || "")
    .replace(/(\S)\/+(?=\s|$)/g, "$1")
    .replace(FOLDERS, " ");
}

function number(n) {
  return Number(n).toLocaleString("en-US");
}

function summarise(message, progress) {
  message = message || "";

  if (/^error/i.test(message)) return { state: "error", label: "Sync failed" };

  if (progress) {
    // A file message is a verb and what it acts on: kept for the tooltip
    const isFile = /^\S+\s+\S/.test(message) && message !== "Synced";
    const text = progress.phase === "building" ? "Building" : "Syncing";
    const count = progress.total
      ? number(progress.done) + " of " + number(progress.total)
      : number(progress.done) + " so far";
    const summary = {
      state: "syncing",
      label: text + " " + count,
      text: text,
      count: count,
    };
    if (isFile) summary.title = message;
    if (progress.total) {
      const done = Math.round((100 * progress.done) / progress.total);
      summary.progress = Math.max(0, Math.min(100, done));
    }
    return summary;
  }

  if (message === "Synced")
    return { state: "synced", label: "Synced just now" };

  // "(3/120) Building /Essays/x.md": the text and the count apart
  const counts = message.match(PROGRESS);
  if (counts) {
    // The verb alone ("Building"), as with any count
    const countedText = counts[3].replace(/\s+\/.*$/, "") || "Syncing";
    const countedCount = number(counts[1]) + " of " + number(counts[2]);
    const percent = Math.round((100 * counts[1]) / Math.max(1, counts[2]));
    return {
      state: "syncing",
      label: countedText + " " + countedCount,
      text: countedText,
      count: countedCount,
      progress: Math.max(0, Math.min(100, percent)),
    };
  }

  return {
    state: "syncing",
    label: shorten(message),
    title: message,
  };
}

module.exports = summarise;
module.exports.shorten = shorten;
