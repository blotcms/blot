const clfdate = require("helper/clfdate");

// A repository was renamed, transferred, deleted, archived or had its
// default branch changed. Step 5 of #3354 follows renames and new default
// branches, and reports deleted repositories.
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
};
