const Express = require("express");
const dashboard = require("../dashboard");
const documentation = require("../documentation");
const readOnly = require("../helper/readOnly");
const configureViews = require("./views");

const site = Express();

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

// The view engine and the locals every page renders with
configureViews(site);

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
      startsWith("/github/webhook"),
      startsWith("/onedrive/webhook"),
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
site.use("/clients", require("../clients/routes"));

// The stripe webhook handler
site.use("/stripe-webhook", require("../dashboard/webhooks/stripe_webhook"));

site.use("/paypal-webhook", require("../dashboard/webhooks/paypal_webhook"));

// The currency to suggest for this visitor's country (helper/geoip), which
// the public footer's script asks for (partials/local-prices.html). Never
// cached: it depends on the address asking.
const currency = require("../dashboard/sign-up/currency");
site.get("/currency", (req, res, next) => {
  // Only this spelling: the proxy bypasses its cache for /currency alone
  // (proxy/config/blot-site.conf), and Express would otherwise answer
  // /currency/ and /Currency too, which the proxy caches
  if (req.path !== "/currency") return next();
  res.set("Cache-Control", "private, no-store");
  res.json({ currency: currency.suggest(req) });
});

// Whether the service is up, which the public footer's script asks for
// (partials/footer.html), from updown.io and kept for a minute
site.get("/service-status", require("./service-status"));

// The documentation
// ------------
// The least important application. It serves the documentation
site.use(documentation);

module.exports = site;
