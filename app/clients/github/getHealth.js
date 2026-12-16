const database = require("./database");
const health = require("clients/health");

// What the site's page shows for a site synced with GitHub. It reads only
// the saved record (never GitHub: this runs on page loads), so it reports
// what the last sync or a webhook found, until the next successful pull
// clears it.
const MESSAGES = {
  REAUTH_REQUIRED:
    "The repository can no longer be reached. Check the GitHub App is still installed on it and not suspended, then reconnect.",
  SOURCE_MISSING:
    "The repository, its default branch or the site's folder in it no longer exists.",
};

module.exports = async function getHealth(blogID) {
  const record = await database.get(blogID);

  if (!record) return health.ok();

  // The person who connected the site can no longer push to the repository
  // (access.js). Shown as Reconnect required: reconnecting with an account
  // that can push clears it.
  if (record.error === "ACCESS_LOST") {
    const who = record.github_login ? ", " + record.github_login + "," : "";
    return health.error([
      {
        code: health.CODES.REAUTH_REQUIRED,
        message:
          "The GitHub account that connected this site" +
          who +
          " can no longer push to " +
          record.owner +
          "/" +
          record.repo +
          ". Reconnect with an account that can.",
        since: record.error_since || undefined,
      },
    ]);
  }

  if (record.error === "REAUTH_REQUIRED" || record.error === "SOURCE_MISSING") {
    return health.error([
      {
        code: record.error,
        message: MESSAGES[record.error],
        since: record.error_since || undefined,
      },
    ]);
  }

  // Setup began but didn't finish
  if (record.error === "SETUP_FAILED") {
    return health.error([
      {
        code: health.CODES.SYNC_ERROR,
        message:
          "Setting up the connection to GitHub didn't finish. Connect the repository again.",
        since: record.error_since || undefined,
      },
    ]);
  }

  if (record.preparing) return health.syncing();

  return health.ok();
};
