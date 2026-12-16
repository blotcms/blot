// The password gate of a protected site (#3207). vhosts calls it only when
// the blog has an accessVersion, so a public site never runs any of this.
//
// Every response of a protected site that this lets through carries
// Blot-Access, the SHA-256 of the site's access token. The proxy's disk
// cache stores it with the page's other headers, and on a hit compares it
// with a SHA-256 of the visitor's cookie (proxy/config/diskcache.lua), so a
// cached page is only served to visitors who entered the password. A
// response without it would be cached for everyone, so it is set before any
// route runs. The few exempt paths below answer the same for everyone and
// carry no part of the site.

const fs = require("fs");
const path = require("path");
const express = require("express");
const Mustache = require("mustache");
const client = require("../../models/client");
const Blog = require("../../models/blog");
const renderView = require("../render/middleware");
const loadTemplate = require("./loadTemplate");

// The endpoints of routes/verify.js, and nothing else under /verify/: a
// post or a 404 there is part of the site
const VERIFY = new Set([
  "/verify/domain-setup",
  "/verify/discover",
  "/verify/subscription-duration",
]);

const COOKIE = "blot_access";
const ROUTE = "/__blot/password";
const MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

// Attempts allowed per visitor's IP and site in each window
const ATTEMPTS = 10;
const WINDOW_SECONDS = 10 * 60;

const VIEW = fs.readFileSync(
  path.join(__dirname, "../views/password.html"),
  "utf-8"
);

const parseForm = express.urlencoded({ extended: false, limit: "4kb" });

module.exports = function password(req, res, next) {
  const blog = req.blog;

  // Answered the same for everyone, and never marked: domain setup and the
  // featured sites' build read /verify/*, and crawlers read robots.txt
  if (VERIFY.has(req.path) && (req.method === "GET" || req.method === "HEAD"))
    return next();

  if (req.path === "/robots.txt") {
    res.set("Content-Type", "text/plain");
    return res.send("User-agent: *\nDisallow: /");
  }

  if (req.path === ROUTE) {
    if (req.method === "POST") return attempt(req, res, next);
    return res.redirect(303, "/");
  }

  res.set("Blot-Access", Blog.password.tokenHash(blog));
  res.set("X-Robots-Tag", "noindex");

  if (cookies(req).some((value) => Blog.password.allows(blog, value)))
    return next();

  return form(req, res, next, { then: req.originalUrl });
};

module.exports.COOKIE = COOKIE;
module.exports.ROUTE = ROUTE;

// Every blot_access value the visitor sent. Another site on blot.im can set
// one for the whole domain, which would shadow this site's own if only the
// first were read; the proxy checks every value the same way.
function cookies(req) {
  const header = req.headers.cookie;
  const values = [];

  if (!header) return values;

  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== COOKIE) continue;
    values.push(part.slice(index + 1).trim());
  }

  return values;
}

// A path on this site, or "/": never another host
// Parsed against a placeholder origin: anything that resolves to another
// origin ("//host", "/\\host", "https://host") falls back to "/", and only
// the path and query of what is left are used
const PLACEHOLDER_ORIGIN = "http://site.invalid";

function localPath(value) {
  if (typeof value !== "string" || value[0] !== "/") return "/";

  let url;

  try {
    url = new URL(value, PLACEHOLDER_ORIGIN);
  } catch (err) {
    return "/";
  }

  if (url.origin !== PLACEHOLDER_ORIGIN) return "/";

  // The parser resolves dot segments after reading the host, so "/.//host"
  // comes back as the path "//host", which a browser reads as another host
  return "/" + url.pathname.replace(/^\/+/, "") + url.search;
}

async function attempt(req, res, next) {
  try {
    await new Promise((resolve, reject) =>
      parseForm(req, res, (err) => (err ? reject(err) : resolve()))
    );
  } catch (err) {
    return next(err);
  }

  const body = req.body || {};
  const then = localPath(body.then);

  try {
    if (await limited(req)) {
      return form(req, res, next, { then, limited: true }, 429);
    }

    if (await Blog.password.check(req.blog.id, body.password)) {
      // The blog as stored: the password check may have raced a change
      const blog = await Blog.get({ id: req.blog.id });

      if (Blog.password.isProtected(blog)) {
        res.cookie(COOKIE, Blog.password.token(blog), {
          path: "/",
          maxAge: MAX_AGE_SECONDS * 1000,
          httpOnly: true,
          sameSite: "lax",
          secure: req.protocol === "https",
        });
      }

      res.set("Cache-Control", "no-store");
      return res.redirect(303, then);
    }
  } catch (err) {
    return next(err);
  }

  return form(req, res, next, { then, wrong: true });
}

// An IPv6 visitor usually has a whole /64, so it counts as one
function network(ip) {
  if (!ip.includes(":") || ip.startsWith("::ffff:")) return ip;

  const [head, tail = ""] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = ip.includes("::")
    ? left.concat(Array(8 - left.length - right.length).fill("0"), right)
    : left;

  return groups.slice(0, 4).join(":") + "::/64";
}

// INCR in a window that starts with the first attempt
async function limited(req) {
  const key =
    Blog.key.password(req.blog.id) + ":attempts:" + network(req.ip || "");
  const replies = await client
    .multi()
    .set(key, "0", { EX: WINDOW_SECONDS, NX: true })
    .incr(key)
    .exec();

  return Number(replies[1]) > ATTEMPTS;
}

// The template's password.html, or the built-in page when it has none or it
// fails to render. Never cached: 401 and 429 are not statuses the proxy
// stores, and no-store keeps other caches from it.
async function form(req, res, next, state, status) {
  res.status(status || 401);
  res.set("WWW-Authenticate", "Blot-Password");
  res.set("Cache-Control", "no-store");
  res.set("X-Robots-Tag", "noindex");
  res.removeHeader("Blot-Access");

  const locals = {
    then: state.then,
    wrong: !!state.wrong,
    limited: !!state.limited,
  };

  try {
    // The blog router runs these after vhosts; the form needs them first.
    // Each resolves with the error it would pass on, if any.
    await new Promise((resolve) => renderView(req, res, resolve));
    const err = await new Promise((resolve) => loadTemplate(req, res, resolve));

    if (!err && req.template) {
      res.locals.password = locals;
      const output = await res.renderViewToString("password.html");

      if (typeof output === "string") {
        res.set("Content-Type", "text/html; charset=utf-8");
        return res.send(output);
      }
    }
  } catch (err) {
    // No password.html (NO_VIEW), or it failed to render: the built-in page
  }

  res.set("Content-Type", "text/html; charset=utf-8");
  res.send(Mustache.render(VIEW, { ...locals, title: req.blog.title || "" }));
}
