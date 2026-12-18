// Whether a walk (sync/fromiCloud.js) can keep Blot's copy of a file rather
// than download it from iCloud. local is the file's entry in Blot's listing
// (localReaddir.js), remote its entry in the macserver's (routes/readdir.js),
// and startedAt when the walk began (ms).
//
// The sizes must match, and the file must not have changed in iCloud since
// Blot last wrote its copy: an edit that keeps the size ("Old" to "New")
// whose push failed is caught only by its time. Blot's copy is written after
// the change it takes, so a remote modifiedTime later than local.modified
// is an edit Blot never took. Blot's own writes to iCloud keep the local
// modified time, cut to the millisecond (macserver/routes/upload.js), so
// they never look newer. The two clocks differ (the Mac or the device the
// edit was made on, and Blot's server), so now and then this downloads a
// file that hasn't changed: download.js then rewrites the same bytes, which
// moves local.modified past the remote's, and later walks keep the file.
//
// A remote time after the walk began is a live edit the macserver is about
// to push, or a clock set ahead: with no later write of Blot's able to pass
// it, the second would download the file in every walk, so both keep the
// size check alone. A later walk catches the first.
module.exports = function localIsCurrent(local, remote, startedAt) {
  if (!local || local.isDirectory) return false;
  if (local.size !== remote.size) return false;

  // A placeholder isn't identical to a file which is now really empty
  if (remote.size === 0 && local.placeholder) return false;

  const remoteModified = Date.parse(remote.modifiedTime);
  if (
    typeof local.modified === "number" &&
    !isNaN(remoteModified) &&
    remoteModified <= startedAt &&
    remoteModified > local.modified
  )
    return false;

  return true;
};
