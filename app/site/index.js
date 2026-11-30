const Express = require("express");
const dashboard = require("dashboard");
const documentation = require("documentation");
const mustache = require("helper/express-mustache");
const config = require("config");
const readOnly = require("helper/readOnly");
const {
  MAX_EMAIL_LENGTH,
  MAX_PASSWORD_LENGTH,
} = require("models/user/auth-limits");

const VIEW_DIRECTORY = config.views_directory;

// Cache ID is used for the static assets
// eventually remove this when you merge
// the assets into a single file
const cacheID = Date.now();

const cdnURLHelper = require("documentation/tools/cdn-url-helper");

const site = Express();

site.locals.cdn = cdnURLHelper({ cacheID, viewDirectory: VIEW_DIRECTORY });
site.locals.maxEmailLength = MAX_EMAIL_LENGTH;
site.locals.maxPasswordLength = MAX_PASSWORD_LENGTH;

// Hide the header added by Express
site.disable("x-powered-by");

// Trust exactly one proxy hop (the NGINX/OpenResty edge on 127.0.0.1).
//
// This is the app that actually handles /sites/log-in (mounted via vhost in
// server.js), so Express resolves req.ip using this app's trust setting. NGINX
// appends the real client address to X-Forwarded-For, so `true` would trust the
// whole chain and let a client spoof req.ip via the left-most XFF entry,
// bypassing the log-in rate limiter. A hop count of 1 pins req.ip to the
// address NGINX appended. Keep this in sync with server.js.
site.set("trust proxy", 1);

// Express 5 parses query strings with the "simple" parser by default, which
// leaves ?a[b]=c as the key "a[b]". Keep the "extended" parser (qs) Express 4
// used: blog templates see req.query as request.query.
site.set("query parser", "extended");

// Register the engine we will use to
// render the views.
site.set("view engine", "html");
site.set("views", VIEW_DIRECTORY);
site.engine("html", mustache);

// For when we want to cache templates
if (config.environment !== "development") {
  site.enable("view cache");
}

const { plan } = config.stripe;

site.locals.layout = "partials/layout";
site.locals.ip = config.ip;
site.locals.date = require("documentation/dates");
site.locals.price = "$" + plan.split("_").pop();
site.locals.interval = plan.startsWith("monthly") ? "month" : "year";
site.locals.cacheID = cacheID;
// The public footer's "Updated …" (partials/footer.html)
site.locals.updated = require("documentation/tools/last-commit");

site.locals.cdnURL = config.cdn.origin;
site.locals.cdn = cdnURLHelper({ cacheID, viewDirectory: VIEW_DIRECTORY });

site.get("/health", (req, res) => {
  res.send("OK");
});

// While the data directory is read-only (helper/readOnly), turn away requests
// that write to it inside the request: dashboard saves and uploads, git
// pushes, the iCloud macserver's uploads (it retries, then asks for a
// resync). Let through what only touches Redis (logging in and out) or only
// queues a sync (the Dropbox and Google Drive webhooks): sync() itself waits
// for the freeze to lift, and the dashboard shows it as a "Sync paused"
// health issue (dashboard/util/get-blog-health). The payment webhooks only
// touch Redis, so they are mounted outside this gate.
const startsWith = (prefix) => (req) => req.path.startsWith(prefix);

site.use(
  "/sites",
  readOnly.rejectWrites({
    allow: [startsWith("/log-in"), startsWith("/account/log-out")],
  })
);
site.use(
  "/clients",
  readOnly.rejectWrites({
    allow: [
      startsWith("/dropbox/webhook"),
      startsWith("/google-drive/webhook/"),
      (req) =>
        req.path.startsWith("/git/") && req.path.endsWith("/git-upload-pack"),
    ],
    // A push starts with this GET. Refusing it, rather than the POST that
    // follows, stops git before it sends anything, so it prints the 503
    // instead of "unexpected disconnect".
    deny: [
      (req) =>
        req.path.startsWith("/git/") &&
        req.path.endsWith("/info/refs") &&
        req.query.service === "git-receive-pack",
    ],
  })
);

// The dashboard
// -------
site.use("/sites", dashboard);

// The client requests handler
site.use("/clients", require("clients/routes"));

// The stripe webhook handler
site.use("/stripe-webhook", require("dashboard/webhooks/stripe_webhook"));

site.use("/paypal-webhook", require("dashboard/webhooks/paypal_webhook"));

// The documentation
// ------------
// The least important application. It serves the documentation
site.use(documentation);

module.exports = site;
