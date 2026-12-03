const normalize = require("helper/urlNormalizer");
const metadataCaseInsensitive = require("helper/metadataCaseInsensitive");
const { getEntryByUrl, hasExactView } = require("../lib/models");
const hasURLMetadata = require("models/entry/hasURLMetadata");
const attachAdjacent = require("../lib/attachAdjacent");
const loadPlugin = require("../lib/loadPlugin");

// A post's title, thumbnails and description as JSON, for templates that preview a link
// to it (e.g. a card shown on hover) without loading the whole page.
const thumbnailJSON = (thumbnail) =>
  thumbnail && thumbnail.url
    ? { url: thumbnail.url, width: thumbnail.width, height: thumbnail.height }
    : null;

const entryJSON = (entry) => ({
  title: entry.title || "",
  url: entry.url,
  page: !!entry.page,
  date: entry.dateStamp ? new Date(entry.dateStamp).toISOString() : null,
  summary: entry.summary || "",
  // The photo's own description: inline HTML once rendered from Markdown
  description: (entry.exif && entry.exif.ImageDescription) || "",
  tags: entry.tags || [],
  thumbnail: entry.thumbnail
    ? {
        small: thumbnailJSON(entry.thumbnail.small),
        medium: thumbnailJSON(entry.thumbnail.medium),
        large: thumbnailJSON(entry.thumbnail.large),
      }
    : null,
});

const normalizeMetadataToggle = function (value) {
  if (typeof value === "undefined" || value === null) return "";
  return String(value).trim().toLowerCase();
};

module.exports = async function entry(req, res, next) {
  req.log("Loading entry");

  try {
    const scheduled = !!req.query.scheduled;
    const blog = req.blog;

    // we use req.path as opposed to req.url
    // because we don't care about the query string.
    // perhaps entry.getByUrl should be responsible
    // for stripping the query string?
    let url = req.path;

    // remove trailing slash
    if (url.slice(-1) === "/") url = url.slice(0, -1);

    // add leading slash
    if (url[0] !== "/") url = "/" + url;

    // Keep path shaping local (slashes + lowercase) but let Entry.getByUrl
    // handle URI decoding so all URL-decoding behavior is centralized there.
    url = url.toLowerCase();

    const entry = await getEntryByUrl(blog.id, url);
    if (!entry || entry.deleted || entry.draft) return next();

    // If comments are enabled in settings, they are shown on all blog posts and pages
    // Disable comments in cases:
    // 1. Blog post metadata DOES have  'Comments: No'
    // 2. Page metadata DOES NOT have   'Comments: Yes'
    const metadataByLowercaseKey = metadataCaseInsensitive(entry.metadata);
    entry.metadataLowercase = metadataByLowercaseKey;
    const commentsToggle = normalizeMetadataToggle(
      metadataByLowercaseKey.comments
    );

    if (commentsToggle === "no" || (commentsToggle !== "yes" && entry.page)) {
      delete blog.plugins.disqus;
      delete blog.plugins.blueskyComments;
    }

    // Redirect this entry to the file from which it was generated
    // I use this when debugging user blogs.
    if (
      entry.path &&
      req.query &&
      req.query.source &&
      req.query.source === "true"
    )
      return res.redirect(entry.path);

    if (entry.scheduled && !scheduled) return next();

    // We check if the url is not the site's index page
    // since it's possible to accidentally set an entry's
    // permalink to this, then never be able to undo it
    // otherwise. Thanks to Jack for discovering this fun bug.
    // We really should check that this URL is not used by
    // any of the template views but will do that in future.
    let comparableUrl = url;

    // Canonical comparison should use a decoded form when possible so
    // encoded and plain unicode request paths are treated the same.
    try {
      comparableUrl = decodeURI(comparableUrl);
    } catch (e) {
      // keep encoded form if malformed
    }

    if (
      normalize(entry.url) !== normalize(comparableUrl) &&
      comparableUrl === "/"
    )
      return next();

    const isOldUrl =
      entry.url && normalize(entry.url) !== normalize(comparableUrl);

    // A template view at exactly this URL beats an entry's old URL, which
    // would otherwise redirect: an imported post that once took /archives and
    // then moved would hide the archives page for ever. It also beats a URL
    // Blot picked for the entry from its title, file name or the permalink
    // format, so a post called "Writing" doesn't hide the template's /writing
    // page. A URL the author chose with Link, Permalink or URL metadata still
    // wins, which is how `Link: /` replaces the index page. Patterns with
    // parameters (e.g. /:slug) don't count, or they would swallow every entry.
    if (
      (isOldUrl || !hasURLMetadata(entry)) &&
      (await hasExactView(blog.template, comparableUrl))
    )
      return next();

    const asJSON = req.query && req.query.format === "json";

    if (!asJSON) await attachAdjacent(blog.id, entry);

    // Ensure the user is always viewing
    // the entry at its latest and greatest URL
    // 301 passes link juice for SEO?
    if (isOldUrl) {
      // Res.direct expects a URL, we shouldnt need
      // to do this now but OK. I feel like we're decoding
      // then recoding then decoding. I should just store
      // valid URI and skip the decoding.
      const redirect = encodeURI(entry.url) + (asJSON ? "?format=json" : "");

      return res.status(301).redirect(redirect);
    }

    if (asJSON) return res.json(entryJSON(entry));

    let pluginHTML = await loadPlugin("entryHTML", blog.plugins);

    // Dont show plugin HTML on a draft.
    // Don't show plugin HTML on a preview subdomain.
    // This is to prevent Disqus getting stuck on one URL.
    if (entry.draft || req.preview) {
      pluginHTML = pluginHTML
        ? "<p><em>Comments are hidden on site previews.</em></p>"
        : "";
    }

    res.locals.partials.pluginHTML = pluginHTML;
    res.locals.entry = entry;

    req.log("Loaded entry");
    res.renderView("entry.html", next);
  } catch (err) {
    return next(err);
  }
};
