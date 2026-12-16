const clfdate = require("../../../helper/clfdate");
const database = require("../database");
const { mark, clear, resync } = require("./sites");

// Repositories were added to or taken out of an installation. A site whose
// repository was taken out can no longer reach it (SOURCE_MISSING); one whose
// repository was added back is cleared and synced.
module.exports = async function installationRepositories(
  payload,
  { delivery }
) {
  const installation = payload.installation || {};
  const added = payload.repositories_added || [];
  const removed = payload.repositories_removed || [];

  console.log(
    clfdate(),
    "GitHub: installation_repositories",
    payload.action,
    "installation",
    installation.id,
    "added",
    added.length,
    "removed",
    removed.length,
    "delivery",
    delivery
  );

  for (const repo of removed) {
    for (const { blogID } of await database.listBlogsByRepo(repo.id)) {
      await mark(blogID, "SOURCE_MISSING");
    }
  }

  for (const repo of added) {
    for (const { blogID } of await database.listBlogsByRepo(repo.id)) {
      const record = await database.get(blogID);
      if (!record || record.error !== "SOURCE_MISSING") continue;
      await clear(blogID, "SOURCE_MISSING");
      await resync(blogID);
    }
  }
};
