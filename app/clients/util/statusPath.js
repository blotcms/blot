// A path for a sync status message, with one leading slash, as in
// "Downloading /Essays/Imagination.md". The dashboard shows only the file's
// name, and it finds the path in a message by that slash
// (app/views/js/sync-summarise.js).
//
// The words for a file in a sync status message, the same in every client
// (they show in the dashboard's status pill, the Sites list, the folder's
// status line and the activity log, which reads them in
// app/dashboard/site/load/recent-activity.js):
//
//   Downloading /path      fetching a file into Blot's folder; also a transfer
//   Uploading /path        copying a file from Blot out to Dropbox, Drive or iCloud
//   Removing /path         a file or folder removed from Blot's folder
//   Moving /from -> /to    a rename or move
//   Creating folder /path  a new folder (never "directory")
//   Building /path         a file being built into a post or page
//   Skipping /path (why)   a file left out: (too large), (not supported),
//                          (name too long)
//   Couldn't <verb> /path  any failure: Couldn't download /x.md, Couldn't
//                          upload, Couldn't remove, Couldn't create folder, Couldn't list
//   Syncing                plain, while a walk checks unchanged files: no
//                          file name
//
// "Synced" ends a sync and an "Error ..." or "Sync failed" message is a
// failed sync (red in the dashboard), so a single file's "Couldn't ..." never
// starts with "Error". Keep a reason after the path free of slashes: the
// dashboard shortens by them.
module.exports = function statusPath(path) {
  return "/" + String(path || "").replace(/^\/+/, "");
};
