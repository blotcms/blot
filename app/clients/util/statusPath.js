// A path for a sync status message, with one leading slash, as in
// "Downloading /Essays/Imagination.md". The dashboard shows only the file's
// name, and it finds the path in a message by that slash
// (app/views/js/sync-summarise.js).
module.exports = function statusPath(path) {
  return "/" + String(path || "").replace(/^\/+/, "");
};
