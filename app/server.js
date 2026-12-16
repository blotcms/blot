const config = require("./config");
const Express = require("express");
const vhost = require("vhost");
const blog = require("./blog");
const site = require("./site");
const trace = require("./helper/trace");
const clfdate = require("./helper/clfdate");
const drain = require("./helper/drain");

// Welcome to Blot. This is the Express application which listens on port 8080.
// NGINX listens on port 80 in front of Express app and proxies requests to
// port 8080. NGINX handles SSL termination, cached response delivery and
// compression. See ../config/nginx for more. Blot does the rest.
const server = Express();

// Removes a header otherwise added by Express. No wasted bytes
server.disable("x-powered-by");

console.log(
  clfdate(),
  "Starting server on port",
  config.port,
  "host",
  config.host
);

// Trust exactly one proxy hop (the NGINX/OpenResty edge on 127.0.0.1).
//
// NGINX appends the real client address to X-Forwarded-For via
// $proxy_add_x_forwarded_for, so with `true` Express would trust the whole
// chain and resolve req.ip to the left-most, client-supplied XFF entry. That
// let a client rotate X-Forwarded-For to get a fresh express-rate-limit bucket
// per request and bypass the log-in rate limiter. With a hop count of 1,
// req.ip is the address NGINX appended, which a client cannot spoof.
server.set("trust proxy", 1);

// Express 5 parses query strings with the "simple" parser by default, which
// leaves ?a[b]=c as the key "a[b]". Keep the "extended" parser (qs) Express 4
// used: blog templates see req.query as request.query.
server.set("query parser", "extended");

// Docker's HEALTHCHECK and the deploy script request localhost/health to see
// whether the process is serving requests. This must come before the blog
// middleware, which looks up the request's host in Redis (there is no blog
// with the host 'localhost'), otherwise an outage of Redis makes every
// container unhealthy. The proxy answers /health itself for public traffic.
// While draining (SIGTERM, see helper/drain.js) it answers 503 so the deploy script
// and Docker see the container is going away; public traffic is failed over
// by closing the listener instead, since nginx does not retry on a 503.
// If you remove this, change monit.rc too.
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
server.get("/health", function (req, res, next) {
  // Only the internal probe (localhost or a loopback address, e.g. the proxy
  // cutover script's 127.0.0.1): routing is not strict, so this would also
  // catch a customer's /health/ page, which the blog serves.
  if (req.path !== "/health" || !LOOPBACK_HOSTS.has(req.hostname))
    return next();
  // do not cache response
  res.set("Cache-Control", "no-store");
  if (drain.isDraining()) return res.status(503).send("Draining");
  res.send("OK");
});

// Once draining, tell keep-alive clients (nginx holds idle upstream
// connections open) to close after this response so server.close() can finish.
server.use(function (req, res, next) {
  if (drain.isDraining()) res.set("Connection", "close");
  next();
});

// Check if the database is healthy. Uses the shared client rather than
// opening a new connection, which would hang while Redis is down.
server.get("/redis-health", async function (req, res) {
  const client = require("./models/client");

  // do not cache response
  res.set("Cache-Control", "no-store");

  try {
    if (!client.isReady) throw new Error("Redis client is not ready");

    let timer;

    try {
      await Promise.race([
        client.ping(),
        new Promise((resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error("Redis ping timed out")),
            2000
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }

    res.send("OK");
  } catch (err) {
    res.status(503).send("Failed to ping redis");
  }
});

// Prevent <iframes> embedding pages served by Blot while allowing
// exceptions for the configured host. Adds both X-Frame-Options and an
// equivalent Content-Security-Policy directive.
server.use(function (req, res, next) {
  if (!config.host) return next();

  const allowFromHeader = config.host;
  const allowFromOrigin = config.protocol + config.host;
  const frameAncestorsSources = ["'self'", allowFromOrigin];
  const frameAncestors = "frame-ancestors " + frameAncestorsSources.join(" ");

  res.set("X-Frame-Options", "ALLOW-FROM " + allowFromHeader);

  const existingCSP = res.get("Content-Security-Policy");

  if (existingCSP && /frame-ancestors/i.test(existingCSP)) {
    return next();
  }

  if (existingCSP) {
    const sanitized = existingCSP.trim().replace(/;$/, "");
    res.set("Content-Security-Policy", sanitized + "; " + frameAncestors);
  } else {
    res.set("Content-Security-Policy", frameAncestors);
  }

  next();
});

// Log response time in development mode
server.use(trace.init);

server.use(require("./request-logger"));

// Blot is composed of two sub applications.

// The Site
// -------------
// Serve the dashboard and public site (the documentation)
// Webhooks from Dropbox and Stripe, git pushes are
// served by these two applications. The dashboard can
// only ever be served for request to the host
server.use(vhost(config.host, site));

// The Webhook forwarder
// -------------
// Forwards webhooks to development environment
if (config.webhooks.server_host) {
  console.log(clfdate(), "Webhooks relay on", config.webhooks.server_host);
  server.use(vhost(config.webhooks.server_host, require("./clients/webhooks")));
}

console.log(clfdate(), "Setting up CDN on", "cdn." + config.host);
// CDN server
server.use(vhost("cdn." + config.host, require("./cdn")));

// The Blogs
// ---------
// Serves the customers's blogs. It should come first because it's the
// most important. We don't know the hosts for all the blogs in
// advance so all requests hit this middleware.
server.use(blog);

// Errors from the site that bubble up to here: respond 503 if Redis is
// unreachable. The blog and dashboard have their own handlers for the same case.
server.use(require("./helper/redisUnavailable").redisUnavailableHandler);

module.exports = server;
