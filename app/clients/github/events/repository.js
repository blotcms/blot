const clfdate = require("../../../helper/clfdate");
const database = require("../database");
const { mark, resync } = require("./sites");

// A repository was renamed, transferred, deleted, archived or had its
// default branch changed. Renames and transfers update the saved owner and
// name (the repository ID is what finds the site, so nothing else moves); a
// deleted repository is SOURCE_MISSING; a new default branch is saved and
// the site is synced from scratch, since its last commit is on the old
// branch. Archiving is only logged: writes to an archived repository fail
// and show as errors.
module.exports = async function repository(payload, { delivery }) {
  const repository = payload.repository || {};

  console.log(
    clfdate(),
    "GitHub: repository",
    payload.action,
    "repo",
    repository.id,
    "delivery",
    delivery
  );

  if (!repository.id) return;

  const sites = await database.listBlogsByRepo(repository.id);

  if (payload.action === "renamed" || payload.action === "transferred") {
    const changes = {};
    if (repository.name) changes.repo = repository.name;
    if (repository.owner && repository.owner.login) {
      changes.owner = repository.owner.login;
    }
    if (!Object.keys(changes).length) return;
    for (const { blogID } of sites) await database.set(blogID, changes);
  } else if (payload.action === "deleted") {
    for (const { blogID } of sites) await mark(blogID, "SOURCE_MISSING");
  } else if (
    payload.action === "edited" &&
    payload.changes &&
    payload.changes.default_branch &&
    repository.default_branch
  ) {
    for (const { blogID } of sites) {
      // No last commit means the next pull compares every file
      await database.set(blogID, {
        branch: repository.default_branch,
        last_commit_sha: "",
      });
      await resync(blogID);
    }
  }
};
