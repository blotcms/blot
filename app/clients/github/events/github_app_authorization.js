const clfdate = require("helper/clfdate");

// Someone revoked their authorization of the App, so their user token no
// longer works. Step 5 of #3354 forgets it.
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
};
