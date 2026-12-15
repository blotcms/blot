const database = require("./database");
const pull = require("./sync/pull");

// Resync from the site's Folder page: compares every file in the repository
// with the folder, downloads what differs and removes what GitHub no longer
// has. Called with the folder lock held (app/dashboard/site/client.js). publish
// is the sync's status, update builds a changed path straight away, and
// signal stops it when the site is disconnected. Resolves to the walk's
// summary, which the dashboard checks for changes (a missed push).
//
// A site with no repository yet has nothing to resync: it is refused with
// GITHUB_NOT_CONNECTED, which the dashboard shows as the status. So is a site
// whose setup hasn't finished or has failed: pull refuses it with
// GITHUB_SETUP_INCOMPLETE, since a full pull would remove the files Blot's
// folder has and GitHub hasn't been given yet.
module.exports = async function resync(blogID, publish, update, signal) {
  const record = await database.get(blogID);

  if (!record || !record.repo_id) {
    const err = new Error(
      "Choose a repository on GitHub before syncing this site"
    );
    err.code = "GITHUB_NOT_CONNECTED";
    throw err;
  }

  // pull queues each path just before it changes the file, and update
  // builds straight away, so the paths are kept and built once every file
  // is in place: built at queue time they'd be built from the old bytes
  // If the pull stops partway (a rate limit, say), the files it already
  // changed are built anyway: a later pull finds their bytes in place and
  // wouldn't build them. A path queued but never written is built from the
  // bytes it still has, which changes nothing. A disconnect (signal) stops
  // the builds too.
  const changed = [];
  try {
    return await pull(blogID, {
      status: publish,
      signal,
      queue: async (path) => {
        changed.push(path);
      },
      full: true,
    });
  } finally {
    for (const path of changed) {
      if (signal && signal.aborted) break;
      await update(path);
    }
  }
};
