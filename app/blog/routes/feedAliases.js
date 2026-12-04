const { getViewByURL } = require("../lib/models");

// Where other platforms put a site's feed (checked against live sites in
// December 2026). Once a site moves to Blot, feed readers keep asking the old
// address, and without this they would get a 404 and stop showing new posts.
// Only requests nothing else answered reach here: a post, page, template
// view, folder file or redirect at one of these addresses wins. Lower case,
// without a trailing slash, matched on the path alone, since Blogger adds a
// query string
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

// Squarespace puts a blog's feed at its own address with ?format=rss
function isFeedRequest(req) {
  const path = req.path.toLowerCase().replace(/\/+$/, "");
  return FEED_PATHS.has(path) || req.query.format === "rss";
}

const BLOT_FEED = "/feed.rss";

module.exports = async function feedAliases(req, res, next) {
  try {
    if (req.method !== "GET" && req.method !== "HEAD") return next();

    if (!isFeedRequest(req)) return next();

    // A template without a feed has nowhere to send the reader
    const template = req.blog && req.blog.template;
    if (!template) return next();

    const { viewName } = await getViewByURL(template, BLOT_FEED);
    if (!viewName) return next();

    res.redirect(301, BLOT_FEED);
  } catch (err) {
    return next(err);
  }
};
