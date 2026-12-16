const clfdate = require("../../../helper/clfdate");
const database = require("../database");
// Through the module, so specs can spy on it
const api = require("../api");
const { mark, clear, resync } = require("./sites");

// The App was installed, uninstalled, suspended or unsuspended, or its
// permissions changed. Uninstalling or suspending cuts off every site on the
// installation (REAUTH_REQUIRED, which getHealth shows); unsuspending clears
// that and syncs them. A later successful pull clears the error anyway.
module.exports = async function installation(payload, { delivery }) {
  const installation = payload.installation || {};
  const id = installation.id;

  console.log(
    clfdate(),
    "GitHub: installation",
    payload.action,
    "installation",
    id,
    "delivery",
    delivery
  );

  if (!id) return;

  if (payload.action === "deleted" || payload.action === "suspend") {
    api.forgetInstallationToken(id);
    for (const blogID of await database.listBlogsByInstallation(id)) {
      await mark(blogID, "REAUTH_REQUIRED");
    }
  } else if (payload.action === "unsuspend") {
    api.forgetInstallationToken(id);
    for (const blogID of await database.listBlogsByInstallation(id)) {
      await clear(blogID, "REAUTH_REQUIRED");
      await resync(blogID);
    }
  }
};
