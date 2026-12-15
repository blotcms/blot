// The short sync status shown at the top right of every site page
// (partials/global-sync.html, js/global-sync.js keeps it live). One of:
//   synced    "Synced 3 min ago"
//   syncing   "Downloading Imagination.md"; with a count, that and "3 of 120"
//             (the icon fills as a ring), or "3 so far" while a transfer's
//             total isn't known (the icon keeps spinning)
//   error     a client health issue's label, or "Sync failed"
//   off       "No folder connected"
// The second argument is the sync's progress (app/sync/progress.js,
// { phase, done, total? }, or null): while there is some the pill is
// syncing, whatever the last message says. The message and progress are read
// by js/sync-summarise.js, the same code the live pill runs, so the two
// always agree; only "Synced 3 min ago" is the server's own.

const summarise = require("../../views/js/sync-summarise");

function ago(when, now = Date.now()) {
  const minutes = Math.floor((now - when) / 60000);
  if (!(minutes >= 1)) return "just now";
  if (minutes < 60) return minutes + " min ago";
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + " hr ago";
  const days = Math.floor(hours / 24);
  return days === 1 ? "1 day ago" : days + " days ago";
}

module.exports = function syncSummary(blog, progress = null) {
  if (!blog.client) return { state: "off", label: "No folder connected" };

  if (blog.healthIssue) {
    return { state: "error", label: blog.healthIssue.label || "Sync failed" };
  }

  const message = (blog.status && blog.status.message) || "Synced";
  const summary = summarise(message, progress);

  if (summary.state === "synced") {
    summary.label = "Synced " + ago(blog.status && blog.status.datestamp);
  }

  return summary;
};

module.exports.ago = ago;
