const clfdate = require("helper/clfdate");

// Repositories were added to or taken out of an installation. Step 5 of
// #3354 reports the sites whose repository was taken out.
module.exports = async function installationRepositories(
  payload,
  { delivery }
) {
  const installation = payload.installation || {};
  console.log(
    clfdate(),
    "GitHub: installation_repositories",
    payload.action,
    "installation",
    installation.id,
    "added",
    (payload.repositories_added || []).length,
    "removed",
    (payload.repositories_removed || []).length,
    "delivery",
    delivery
  );
};
