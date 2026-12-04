const { getViewByURL } = require("../lib/models");

// Where other platforms put a site's feed (checked against live sites in
// December 2026). Once a site moves to Blot, feed readers keep asking the old
// address, and without this they would get a 404 and stop showing new posts.
// Only requests nothing else answered reach here: a post, page, template
// view, folder file or redirect at one of these addresses wins. Lower case,
// without a trailing slash, matched on the path alone, since Blogger adds a
// query string. Squarespace's ?format=rss is formatRSS, below
const FEED_PATHS = new Set([
  // WordPress, Substack, Medium, Bear Blog; Ghost redirects /feed/ to /rss/
  "/feed",
  // WordPress
  "/feed/rss",
  "/feed/rss2",
  "/feed/rdf",
  "/feed/atom",
  "/atom",
  // Ghost, Tumblr, Bear Blog
  "/rss",
  // Blogger
  "/feeds/posts/default",
  "/feeds/posts/summary",
  // Blogger, Tumblr, Bear Blog
  "/rss.xml",
  "/atom.xml",
  // Substack, Micro.blog, Bear Blog, Jekyll
  "/feed.xml",
  // Micro.blog
  "/feed.json",
  // Hugo
  "/index.xml",
]);

const BLOT_FEED = "/feed.rss";

// Sends the request to the site's feed, when its template has one
async function toFeed(req, res, next) {
  try {
    if (req.method !== "GET" && req.method !== "HEAD") return next();

    // A template without a feed has nowhere to send the reader
    const template = req.blog && req.blog.template;
    if (!template) return next();

    const { viewName } = await getViewByURL(template, BLOT_FEED);
    if (!viewName) return next();

    res.redirect(301, BLOT_FEED);
  } catch (err) {
    return next(err);
  }
}

// After everything else: a feed address nothing on the site answered
function feedAliases(req, res, next) {
  const path = req.path.toLowerCase().replace(/\/+$/, "");
  if (!FEED_PATHS.has(path)) return next();
  return toFeed(req, res, next);
}

// Before posts and pages: Squarespace puts a blog's feed at the blog's own
// address with ?format=rss, and that address is often the homepage, which a
// Blot site always answers. Blot reads ?format= itself (?format=json on a
// post), so ?format=rss means the feed wherever it appears
function formatRSS(req, res, next) {
  if (!req.query || req.query.format !== "rss") return next();
  return toFeed(req, res, next);
}

module.exports = feedAliases;
module.exports.formatRSS = formatRSS;
