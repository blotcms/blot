const eachLimit = require("../../helper/eachLimit");
const { join, dirname, basename, sep } = require("path");
const folder = require("../../storage/folder");
const client = require("../client");
const ensure = require("../../helper/ensure");
const urlNormalizer = require("../../helper/urlNormalizer");
const Entry = require("../entry");
const Template = require("../template");
const isRegex = require("./util").isRegex;

// Blot only checks a site's redirects once it has failed to find anything
// else to serve for a URL (see app/blog/index.js for the order of routes).
// A redirect whose 'from' is already served by a post, a page, a template
// view, a file in the folder, or one of Blot's own routes therefore never
// runs. That surprises people, so we look for those cases and explain them.

// Paths assets.js refuses to serve, meaning a redirect for them still runs
const UNSERVED_PATTERNS = ["..", ".php", "/.git", "\0"];

// Stops a site with an enormous number of redirects hammering the disk
const MAX_PATHS_CHECKED_ON_DISK = 500;

// Stands in for the blog's folder when joining candidate paths
const FOLDER = "/folder";

async function conflicts(blog, redirects) {
  ensure(blog, "object").and(redirects, "array");

  const paths = redirects.map(function (redirect) {
    return comparablePath(redirect && redirect.from);
  });

  const results = paths.map(function () {
    return null;
  });

  checkBlotRoutes(paths, results);

  await checkEntries(blog.id, paths, results);
  await checkTemplateViews(blog.template, paths, results);
  await checkFolder(blog.id, paths, results);

  return results;
}

// Returns the path a request would need to use for this redirect to match,
// or null when we can't say anything useful about it. Redirects.check tests
// the 'from' against req.url, so anything which isn't a plain path on this
// site is either a pattern we don't try to resolve or never matched at all.
function comparablePath(from) {
  if (typeof from !== "string" || !from.trim()) return null;

  from = from.trim();

  if (isRegex(from)) return null;
  if (from.indexOf("://") > -1) return null;

  return urlNormalizer(from) || null;
}

function pending(paths, results) {
  const indexes = [];

  paths.forEach(function (path, index) {
    if (path && !results[index]) indexes.push(index);
  });

  return indexes;
}

function checkBlotRoutes(paths, results) {
  pending(paths, results).forEach(function (index) {
    const purpose = blotRoute(paths[index]);

    if (!purpose) return;

    results[index] = {
      type: "route",
      path: paths[index],
      message:
        "This redirect will not be used because Blot uses " +
        paths[index] +
        " for " +
        purpose +
        ".",
    };
  });
}

// Routes which Blot always handles itself, from app/blog/index.js. Routes
// which fall through when they have nothing to serve, such as /robots.txt
// and the draft previews, are deliberately absent: a redirect for one of
// those URLs does run.
function blotRoute(path) {
  if (path === "/") return "the list of posts on your site";
  if (path === "/search") return "the search page on your site";
  if (path === "/random") return "a link to a random post on your site";
  if (path === "/layout.css") return "a file it serves on every site";
  if (path === "/verify/domain-setup") return "checking your domain's setup";
  if (path === "/verify/subscription-duration")
    return "checking your subscription";
  if (path === "/verify/discover") return "checking your Discover setting";
  if (/^\/page\/[^/]+$/.test(path)) return "the list of posts on your site";
  if (/^\/tagged\/[^/]+(\/page\/[^/]+)?$/.test(path))
    return "the list of posts with a given tag";

  return null;
}

async function checkEntries(blogID, paths, results) {
  const indexes = pending(paths, results);

  if (!indexes.length) return;

  // One round trip tells us which paths are worth loading in full. Most
  // redirects don't point at an existing post, so this usually ends here.
  const keys = indexes.map(function (index) {
    return Entry.key.url(blogID, decodeURISafely(paths[index]));
  });

  const entryIDs = await client.mGet(keys);

  const candidates = indexes.filter(function (index, position) {
    return !!entryIDs[position];
  });

  await eachLimit(candidates, 10, async function checkEntry(index) {
    // A failed lookup is the same as no entry
    const entry = await Entry.getByUrl(blogID, paths[index]).catch(
      function () {}
    );

    // Blot skips these too, so the redirect still runs
    if (!entry || entry.deleted || entry.draft || entry.scheduled) return;

    results[index] = {
      type: entry.page ? "page" : "post",
      path: paths[index],
      message:
        "This redirect will not be used because " +
        (entry.page ? "a page" : "a post") +
        " on your site is already published at " +
        paths[index] +
        ".",
    };
  });
}

async function checkTemplateViews(templateID, paths, results) {
  const indexes = pending(paths, results);

  if (!templateID || !indexes.length) return;

  const urls = indexes.map(function (index) {
    return decodeURIComponentSafely(paths[index]);
  });

  const viewNames = await Template.getViewsByURLs(templateID, urls);

  indexes.forEach(function (index, position) {
    if (!viewNames[position]) return;

    results[index] = {
      type: "view",
      path: paths[index],
      message:
        "This redirect will not be used because your template renders " +
        paths[index] +
        " using the view " +
        viewNames[position] +
        ".",
    };
  });
}

async function checkFolder(blogID, paths, results) {
  const indexes = pending(paths, results).filter(function (index) {
    return isServed(paths[index]);
  });

  if (!indexes.length || indexes.length > MAX_PATHS_CHECKED_ON_DISK) return;

  await eachLimit(indexes, 10, async function checkPath(index) {
    const candidates = filesWhichWouldBeServed(paths[index]);
    let file;

    // In order, stopping at the first file which exists
    for (const candidate of candidates) {
      if (await isFile(blogID, candidate)) {
        file = candidate;
        break;
      }
    }

    if (file)
      results[index] = {
        type: "file",
        path: paths[index],
        message:
          "This redirect will not be used because a file in your folder is already published at " +
          paths[index] +
          ".",
      };
  });
}

function isServed(path) {
  return !UNSERVED_PATTERNS.some(function (pattern) {
    return path.indexOf(pattern) > -1;
  });
}

// The files assets.js will try, in order, for a given request. We skip its
// case-insensitive walk of the folder, which is expensive, so a file whose
// name is capitalized differently to the redirect goes unnoticed.
function filesWhichWouldBeServed(url) {
  const path = decodeURIComponentSafely(url);

  return [
    path,
    path + "/index.html",
    path + "/_index.html",
    path + ".html",
    join(dirname(path), "_" + basename(path) + ".html"),
  ]
    .map(function (candidate) {
      return join(FOLDER, candidate);
    })
    .filter(function (candidate) {
      // Don't let a path escape the site's folder (storage/folder would
      // clamp it inside instead, and find a different file)
      return candidate.startsWith(FOLDER + sep);
    })
    .map(function (candidate) {
      return candidate.slice(FOLDER.length);
    });
}

async function isFile(blogID, file) {
  try {
    const stat = await folder.stat(blogID, file);
    return !stat.isDirectory;
  } catch (err) {
    return false;
  }
}

// Entry.getByUrl and app/blog/routes/view.js decode the URL differently, so we
// match whichever the lookup we're about to make uses.
function decodeURISafely(url) {
  try {
    return decodeURI(url);
  } catch (e) {
    return url;
  }
}

function decodeURIComponentSafely(url) {
  try {
    return decodeURIComponent(url);
  } catch (e) {
    return url;
  }
}

module.exports = conflicts;
