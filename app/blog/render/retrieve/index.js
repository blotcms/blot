const ensure = require("../../../helper/ensure");
const { isRedisUnavailableError } = require("../../../helper/redisUnavailable");
const { pageNotFoundError } = require("../../lib/pageNotFound");
const { LISTING_RETRIEVE } = require("../listingViews");

const all_entries = require("./all_entries");
const all_tags = require("./all_tags");
const recent_entries = require("./recent_entries");
const latest_entry = require("./latest_entry");
const is_active = require("./is_active");
const absolute_urls = require("./absolute_urls");
const encode_json = require("./encode_json");
const encode_xml = require("./encode_xml");
const encode_uri_component = require("./encode_uri_component");
const app_css = require("./app_css");
const app_js = require("./app_js");

const dictionary = {
  absolute_urls: absolute_urls,
  active: require("./active"),
  all_entries: all_entries,
  all_tags: all_tags,
  app_css: app_css,
  app_js: app_js,
  archives: require("./archives"),
  asset: require("./asset"),
  avatar_url: require("./avatar_url"),
  cdn: require("./cdn"),
  encode_json: encode_json,
  encode_uri_component: encode_uri_component,
  encode_xml: encode_xml,
  feed_url: require("./feed_url"),
  // A folder of the blog, paged, with real URLs (plan issue #2693, step 9)
  folder: require("./folder"),
  // The retriever {{#folder}} replaced, which a few customer templates still
  // use: files at ?path=, unpaged. Remove once no view names it (#2693)
  folder_legacy: require("./folder_legacy"),
  is: require("./is"),
  is_active: is_active,
  latest_entry: latest_entry,
  light_or_dark: require("./light_or_dark"),
  plugin: require("./plugin"),
  popular_tags: require("./popular_tags"),
  posts: require("./posts"),
  recent_entries: recent_entries,
  rgb: require("./rgb"),
  search_query: require("./search_query"),
  search_results: require("./search_results"),
  tagged: require("./tagged"),
  total_posts: require("./total_posts"),
  updated: require("./updated"),
};

module.exports = async function retrieve(req, res, needed) {
  ensure(req, "object").and(needed, "object");

  const locals = {};
  req.retrieve = needed;
  req.listingPages = {};

  await Promise.all(
    Object.keys(needed).map(async (localName) => {
      if (dictionary[localName] === undefined) {
        return;
      }

      req.log("Retrieving local", localName);

      try {
        const value = await dictionary[localName](req, res);
        if (value !== undefined) locals[localName] = value;
      } catch (err) {
        // getPage rejects invalid :page with statusCode 400. Listing views
        // retrieve posts inside renderView, so that error must surface.
        if (err && err.statusCode) throw err;
        // A Redis outage must not render an incomplete page, the proxy would
        // cache it for a year. Let it reach the 503 handler.
        if (isRedisUnavailableError(err)) throw err;
        // A template error (e.g. augmenting all_entries/archives - see
        // render/load/augmentedEntries.js) must render the error page, as it
        // did when augmentation only ran in loadView, not a 200 without the
        // local that the proxy would cache.
        if (err && err.code === "BADTEMPLATE") throw err;
        // Known trade-off: /, /tagged/:tag and /search used to have their
        // own try/catch -> next(err), so any fetch error (a Redis hiccup in
        // Tags.tagged/Entry.get, a bug in Entry.search, ...) rendered
        // the error.html page. Now that those routes fetch through the same
        // retrieve pass as every other local, an error here without a
        // statusCode is just logged and the page renders as if that local
        // were empty - a 200 with a missing/empty listing instead of an
        // error page. Accepted for now; revisit if this masks real
        // incidents. See PR #1886.
        console.log(err);
      }

      req.log("Retrieved local", localName);
    })
  );

  req.log("Retrieved all locals");
  assertListingsInRange(req, res);
  return locals;
};

// A page past the last one is a 404 (page 1 never is), but only by the
// view's main listing: {{#posts}} on entries.html, {{#tagged}} on
// tagged.html. A view without one, such as a custom view with a :page URL,
// is a 404 only when every listing it shows is past its last page, so a
// sidebar {{#posts}}, or a tag list with its own tagged_page_size, never
// hides a page its other listing still has. Not while the error page itself
// renders, since its own listings read the same page number.
function assertListingsInRange(req, res) {
  if (res && res.locals && res.locals.error) return;

  const pages = req.listingPages || {};
  const main = LISTING_RETRIEVE[req.viewName];
  const deciding =
    main && pages[main] !== undefined ? [pages[main]] : Object.values(pages);

  if (deciding.length && deciding.every(Boolean)) throw pageNotFoundError();
}

// Every name (canonical + alias) blot knows how to fetch. Exposed so
// models/template can tell a real retrieve dependency from stale metadata.
module.exports.dictionary = dictionary;
