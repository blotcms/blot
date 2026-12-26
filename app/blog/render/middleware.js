const ERROR = require("./error");
const loadView = require("./load");
const { absoluteURL } = require("./load/augment");
const finalRender = require("./main");
const retrieve = require("./retrieve");
const listingViews = require("./listingViews");
const { carryListPagination } = require("./retrieve/helpers/listPagination");
const { getFullView } = require("../lib/models");

const ensure = require("../../helper/ensure");
const extend = require("../../helper/extend");
const getTemplateSortOptions = require("../sortOptions");
const { isRedisUnavailableError } = require("../../helper/redisUnavailable");
const config = require("../../config");
const fromCloudflare = require("../lib/fromCloudflare");
const cdnOrigin = require("../lib/cdnOrigin");
const cdnSpike = require("../../helper/cdnSpike");
const CACHE = config.cache;

const CONTENT_TYPE = "Content-Type";
const CACHE_CONTROL = "Cache-Control";

const BLOT_CDN_TOKEN = require("./replaceFolderLinks/cdnToken");
const folderManifestUrl = require("./folderManifestUrl");
const renderTimeMetric = require("./renderTimeMetric");

// Injected at the end of preview pages, see below. Embedded in the template
// editor, it tells the editor the preview is out of date and waits for the
// editor to load the new one beside this page and swap it in, so the page you
// see never reloads in front of you. Anywhere else (a preview opened in its
// own tab, an editor which does not answer) it reloads itself. Once its fonts
// have loaded it tells the editor it is ready to be shown.
const PREVIEW_SCRIPT = `<script>(function () {
  var embedded = window.parent !== window;
  window.addEventListener("load", function () {
    var fonts = document.fonts ? document.fonts.ready : Promise.resolve();
    fonts.then(function () {
      if (embedded) window.parent.postMessage({ type: "preview:ready" }, "*");
    });
  });
  new EventSource("/__blot/preview/reload").onmessage = function () {
    if (!embedded) return window.location.reload();
    var acknowledged = false;
    window.addEventListener("message", function (event) {
      if (event.source === window.parent && event.data && event.data.type === "preview:ack") acknowledged = true;
    });
    window.parent.postMessage({ type: "preview:changed", path: window.location.pathname + window.location.search }, "*");
    setTimeout(function () { if (!acknowledged) window.location.reload(); }, 300);
  };
})();</script>`;

// A listener, since setting window.onload would replace the template's own
const PREVIEW_PAGE_SCRIPT =
  "<script>window.addEventListener('load', function() {window.top.postMessage('iframe:' +  window.location.pathname, '*');});</script>";

// Adds html at the end of a page's body. That is its last </body>, since an
// earlier one is text in a script or a code sample. HTML lets a page leave the
// tag out, so then it goes at the end, but not in a fragment, such as a view
// that another page fetches.
function appendToBody(page, html) {
  // Not found in a lowercase copy, which can be longer: "İ" becomes two characters
  const end =
    Array.from(page.matchAll(/<\/body>/gi), (m) => m.index).pop() ?? -1;

  if (end > -1) return page.slice(0, end) + html + page.slice(end);

  return /<(!doctype|html|head|body)\b/i.test(page) ? page + html : page;
}

const cacheDuration = "public, max-age=31536000, immutable";
const JS = "text/javascript";
const STYLE = "text/css";

module.exports = function attachRenderView(req, res, _next) {
  res.renderView = render;
  res.renderViewToString = renderToString;
  return _next();

  // Renders a view to a string instead of responding with it (the CDN
  // manifest build and the draft preview use this). Resolves with the output,
  // or the debug locals when the request asked for ?debug or ?json, and
  // null when the request has no template. Rejects with what render() passes to next(err).
  async function renderToString(name) {
    ensure(name, "string");

    // As render(): without a template there is nothing to render
    if (!req.template) return null;

    const built = await build(name);

    if (built.debugJSON !== undefined) return JSON.parse(built.debugJSON);

    return built.output;
  }

  // Renders a view and responds with it. Errors go to next(err).
  async function render(name, next) {
    ensure(name, "string").and(next, "function");

    if (!req.template) return next();

    // Timed from here to the actual res.send(output) below, which is the
    // one point every real page request converges on - not the debug/json
    // inspection branch or renderToString (e.g. CDN manifest generation).
    const renderStartedAt = process.hrtime.bigint();

    const blog = req.blog;

    try {
      const built = await build(name);

      if (built.debugJSON !== undefined) {
        res.set("Cache-Control", "no-cache");
        res.type("json");
        return res.send(built.debugJSON);
      }

      let output = built.output;
      const viewType = built.viewType;

      // Expose the rendered HTML source in the template editor's Output tab.
      // This is limited to preview hosts and returns plain text so the HTML
      // is displayed as source instead of being executed by the browser.
      if (
        req.preview &&
        req.query &&
        req.query.output === "true" &&
        viewType === "text/html"
      ) {
        res.set("Cache-Control", "no-cache");
        res.type("text/plain");
        return res.send(output);
      }

      // We need to persist the page shown on the preview inside the
      // template editor. To do this, we send the page viewed to the
      // parent window (i.e. the page which embeds the preview in an
      // iframe). If we can work out how to do this in a cross origin
      // fashion with injecting a script, then remove this.
      // Neither script goes in a demo shown with a visitor's colours and
      // fonts (middleware/demo-overrides.js): there is no editor to tell,
      // and each visitor would hold a reload stream open.
      if (req.preview && !req.previewOverrides && viewType === "text/html") {
        // Refresh the preview when rendered output changes: folder sync, or a
        // template editor save of package.json locals. See
        // helper/publishPreviewReload.js and blog/routes/preview-reload.js.
        output = appendToBody(output, PREVIEW_PAGE_SCRIPT + PREVIEW_SCRIPT);
      }

      // Browsers keep JavaScript and CSS for a year only at a versioned URL:
      // {{#asset}} adds ?cache={{cacheID}}, which changes whenever the blog
      // does ({{#cdn}} links skip the blog's host altogether). Everything
      // else, pages and feeds included, is revalidated on every use: without
      // a Cache-Control, browsers would treat a page as fresh for a tenth of
      // its Last-Modified age and hide new posts from returning readers. The
      // ETag and Last-Modified make that a 304 from the proxy's cache.
      if (
        CACHE &&
        !req.preview &&
        req.query.cache &&
        (viewType === STYLE || viewType === JS)
      ) {
        res.header(CACHE_CONTROL, cacheDuration);
      } else if (!res.get(CACHE_CONTROL)) {
        res.header(CACHE_CONTROL, "no-cache");
      }

      try {
        req.log("Sending response");
        res.header(CONTENT_TYPE, viewType);
        // This lets browsers send 'If-Modified-Since' requests
        // to check if the page has changed since the last time. Not on
        // previews: saving a template the blog hasn't installed leaves the
        // blog's cacheID alone (models/template/util/cacheID), so the date
        // would vouch for a preview that has changed. The ETag still lets
        // them revalidate.
        if (!req.preview) {
          res.header("Last-Modified", new Date(blog.cacheID).toUTCString());
        }
        // Templates can expose CSS/JS through this same path (view.js routes
        // any URL to whatever view matches, not just pages) - only count
        // actual HTML page renders, not asset requests with very different
        // latency and cache behavior.
        if (viewType === "text/html") {
          renderTimeMetric.record(
            Number(process.hrtime.bigint() - renderStartedAt) / 1e6
          );
        }
        res.send(output);
      } catch (e) {
        next(e);
      }
    } catch (err) {
      return next(err);
    }
  }

  // Everything up to the output: resolves with { output, viewType }, or
  // { debugJSON } for ?debug and ?json.
  async function build(name) {
    const blog = req.blog;
    const templateID = req.template.id;
    const cloudflare = fromCloudflare(req);

    // The real CDN origin, downgraded to http when the request itself was
    // served over http and isn't behind Cloudflare - mirrors the existing
    // protocol-downgrade trick for the {{cdn}}/{{public}} helper case below.
    function resolveCdnOrigin() {
      return cdnOrigin(req);
    }

    const response = await getFullView(blog.id, req.template.id, name, {
      blogCacheID: blog.cacheID,
      templateCacheID: req.template.cacheID,
      log: req.log,
    });

    if (!response) {
      const err = new Error(
        `The view '${name}' does not exist under templateID=${templateID}`
      );
      err.code = "NO_VIEW";
      err.view = name;
      throw err;
    }

    req.log("Loaded view");

    const viewLocals = response[0];
    const viewPartials = response[1];
    const missingLocals = response[2];
    const viewType = response[3];
    const view = response[4];
    // The view's URL patterns, which pagination URLs are built from
    req.viewURLPatterns = response[6] || [];
    // Only an explicit false skips resolving backlinks, and not for
    // ?debug and ?json, which dump every local, backlinks included.
    req.usesBacklinks =
      response[5] !== false ||
      !!(req.query && (req.query.debug || req.query.json));
    const query = Object.keys(req.query).length ? { query: req.query } : {};

    // Locals whose value is a link to a folder file point at the CDN
    // (see folderManifestUrl)
    extend(res.locals)
      .and(query)
      .and(folderManifestUrl.locals(req, viewLocals))
      .and(folderManifestUrl.locals(req, req.template.locals))
      .and(blog.locals);

    // Menu items get an absoluteURL like entries do. blogURL depends on the
    // host the request arrived on, so it is set per request, on copies.
    if (Array.isArray(res.locals.menu)) {
      res.locals.menu = res.locals.menu.map((item) =>
        typeof item.url === "string" && item.url[0] === "/"
          ? { ...item, absoluteURL: absoluteURL(blog.locals.blogURL, item.url) }
          : item
      );
    }

    // Templates may configure sorting as nested `sort: { by, direction }`.
    // Expose the resolved selection as flat sort_by / sort_order so views
    // (e.g. Hypertext's navigation) don't have to re-derive it.
    if (req.template.locals && req.template.locals.sort) {
      const resolvedSort = getTemplateSortOptions(req.template.locals);
      if (resolvedSort.sortBy !== undefined)
        res.locals.sort_by = resolvedSort.sortBy;
      if (resolvedSort.order !== undefined)
        res.locals.sort_order = resolvedSort.order;
    }

    extend(res.locals.partials).and(viewPartials);

    listingViews.ensureRetrieve(name, missingLocals);

    // Lets retrievers (recent_entries) treat feed.rss differently
    req.viewName = name;

    const foundLocals = await retrieve(req, res, missingLocals);
    extend(res.locals).and(foundLocals);
    // extend rebuilds arrays, dropping posts.pagination
    carryListPagination(res.locals, foundLocals);
    listingViews.aliasLocals(name, req, res, foundLocals);

    try {
      await loadView(req, res);
    } catch (e) {
      // An outage is not a template problem, and a 400 would be cached
      throw isRedisUnavailableError(e) ? e : ERROR.BAD_LOCALS();
    }

    const locals = res.locals;
    const partials = res.locals.partials;

    // This is a public inspection interface for public blog pages. Its
    // output intentionally includes partials, template and blog locals,
    // and rendered published-entry data: Blot treats everything in the
    // public render context as public. Never put credentials, private
    // account data, unpublished entries, or other secrets in res.locals.
    // Keep this response no-cache and public (not preview-only) unless
    // Blot's public-template policy changes.
    if (req.query && (req.query.debug || req.query.json)) {
      // res.locals.entry.html (and any other locals derived from entry
      // HTML) can contain build-time-baked %%BLOT_CDN%% tokens (see
      // app/build/plugins/folderAssets) that are normally only resolved
      // by the unconditional replace below, which runs after
      // finalRender - this branch returns before that point. Resolve
      // the token here too, the same way, so this endpoint never leaks
      // the raw placeholder instead of a working CDN URL.
      const debugJSON = JSON.stringify(res.locals)
        .split(BLOT_CDN_TOKEN)
        .join(resolveCdnOrigin());

      return { debugJSON };
    }

    let output;

    try {
      output = finalRender(view, locals, partials);
    } catch (e) {
      throw ERROR.BAD_LOCALS();
    }

    // Replace protocol of CDN links for requests served over HTTP. This
    // is the separate, pre-existing {{cdn}}/{{public}} template-helper
    // case, which hardcodes config.cdn.origin directly.
    if (
      viewType.indexOf("text/") > -1 &&
      req.protocol === "http" &&
      cloudflare === false &&
      output.indexOf(config.cdn.origin) > -1
    ) {
      output = output
        .split(config.cdn.origin)
        .join(config.cdn.origin.split("https://").join("http://"));
    }

    // Resolve the %%BLOT_CDN%% token baked into build-time-baked entry
    // HTML (see app/build/plugins/folderAssets) into the real CDN
    // origin. This must run unconditionally - for both the callback path
    // (e.g. CDN manifest generation) and the normal response path below
    // - since it's the one place every path converges. This is also the
    // natural future hook for CDN white-labeling / same-host routing:
    // only this resolution step would need to change.
    if (output.indexOf(BLOT_CDN_TOKEN) > -1) {
      output = output.split(BLOT_CDN_TOKEN).join(resolveCdnOrigin());
    }

    // The CDN prototype (#3259) serves versioned files on the site's own
    // host, so pages it fetches link to them there
    if (req.cdnSpikeOrigin && viewType.indexOf("text/html") > -1) {
      output = cdnSpike.sameHostAssets(output);
    }

    return { output, viewType };
  }
};
