const clfdate = require("../../../helper/clfdate");
const database = require("../database");

// Someone revoked their authorization of the App, so their user and refresh
// tokens no longer work. Forget them. Syncs run on installation tokens, so
// the sites keep syncing and there is no error to show.
module.exports = async function githubAppAuthorization(payload, { delivery }) {
  const sender = payload.sender || {};
  console.log(
    clfdate(),
    "GitHub: github_app_authorization",
    payload.action,
    "user",
    sender.id,
    "delivery",
    delivery
  );

  if (payload.action !== "revoked" || !sender.id) return;

  for (const blogID of await database.listBlogsByUser(sender.id)) {
    await database.set(blogID, {
      user_token: "",
      user_token_expires_at: 0,
      refresh_token: "",
      refresh_token_expires_at: 0,
    });
  }
};
