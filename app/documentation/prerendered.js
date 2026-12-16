// Serves the pages ./prerender.js built ahead, when the image was built.
// A request for one of them, a GET or HEAD without a query string, gets the
// file, with the host and IP placeholders swapped for this config's, and an
// ETag, so the proxy's revalidation is answered with a 304. Anything else
// falls through to the router, which renders as before.
//
// In development the views change under the server, so built pages are
// served only when BLOT_PRERENDERED=1 asks for them (to try the production
// path); otherwise the router renders each request.
const { join } = require("path");
const fs = require("fs");
const crypto = require("crypto");
const config = require("../config");
const { LRUCache } = require("lru-cache");
const { DIRECTORY, MANIFEST } = require("./prerender");

const ENABLED =
  config.environment !== "development" || process.env.BLOT_PRERENDERED === "1";

const ROOT = join(config.views_directory, DIRECTORY);

// The pages as served, swapped and with their ETags: most are a few KB and
// the homepage about 260 KB, so this holds them all
const pages = new LRUCache({
  maxSize: 32 * 1024 * 1024,
  sizeCalculation: (page) => page.html.length || 1,
});

let manifest;

function load() {
  if (manifest !== undefined) return manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(join(ROOT, MANIFEST), "utf8"));
  } catch (e) {
    manifest = null;
  }
  return manifest;
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function page(path) {
  const cached = pages.get(path);
  if (cached) return cached;

  const file = manifest.pages[path];
  if (!file) return null;

  let html;
  try {
    html = fs.readFileSync(join(ROOT, file), "utf8");
  } catch (e) {
    return null;
  }

  const { host, ip } = manifest.sentinel;
  html = html
    .replace(new RegExp(escape(host), "g"), config.host)
    .replace(new RegExp(escape(ip), "g"), config.ip);

  const etag =
    '"' +
    crypto.createHash("sha1").update(html).digest("base64").slice(0, 27) +
    '"';

  const result = { html, etag };
  pages.set(path, result);
  return result;
}

function prerendered(req, res, next) {
  if (!ENABLED || (req.method !== "GET" && req.method !== "HEAD"))
    return next();
  if (req.originalUrl.includes("?") || !load()) return next();

  let path = req.path;
  if (path.length > 1) path = path.replace(/\/+$/, "");

  const built = page(path);
  if (!built) return next();

  res.set("ETag", built.etag);
  res.type("html");
  // res.send answers a matching If-None-Match with a 304
  res.send(built.html);
}

module.exports = prerendered;

// The paths of the pages built ahead, or null without a manifest
// (./sitemap.js)
module.exports.manifestPages = () => {
  const loaded = load();
  return loaded ? Object.keys(loaded.pages) : null;
};
