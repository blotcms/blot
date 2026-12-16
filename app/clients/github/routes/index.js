// The dashboard routes are mounted on a site in the dashboard, behind its
// session. The site routes are public: the OAuth callback and the webhook.
const dashboard = require("./dashboard");
const site = require("./site");

module.exports = { dashboard, site };
