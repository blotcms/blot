const config = require("config");
const trailTitle = require("./trail-title");
const Express = require("express");
const redirector = require("./redirector");
const home = require("./home");
const { join } = require("path");

const documentation = Express.Router();

const VIEW_DIRECTORY = config.views_directory;

// The pages built ahead, when the image was built (./prerender.js)
documentation.use(require("./prerendered"));

// Pages without a pane or finder window skip their stylesheet
documentation.use(require("./windows-stylesheet"));

// Each file type's page: its extensions and On this page
const fileExtensions = require("./file-extensions");
documentation.get(fileExtensions.PATHS, fileExtensions.fileExtensions);

documentation.get(
  ["/how/format/{*splat}", "/how/math", "/how/metadata"],
  function (req, res, next) {
    res.locals["show-on-this-page"] = true;
    next();
  }
);

const files = [
  "/favicon-180x180.png",
  "/favicon-32x32.png",
  "/favicon-16x16.png",
  "/favicon.ico",
];

for (const path of files) {
  documentation.get(path, (req, res) =>
    res.sendFile(join(VIEW_DIRECTORY, path), {
      lastModified: false, // do not send Last-Modified header
      maxAge: "1y", // cache long-term
      acceptRanges: false, // do not allow ranged requests
      immutable: true, // the file will not change
      dotfiles: "allow", // Express 5 checks every segment of an absolute path
    })
  );
}

// serve the VIEW_DIRECTORY as static files
documentation.use(
  Express.static(VIEW_DIRECTORY, {
    index: false, // Without 'index: false' this will server the index.html files inside
    redirect: false, // Without 'redirect: false' this will redirect URLs to existent directories
    maxAge: "1y", // cache long-term
    immutable: true,
  })
);

const directories = ["/fonts", "/css", "/images", "/js", "/videos"];

for (const path of directories) {
  documentation.use(
    path,
    Express.static(VIEW_DIRECTORY + path, {
      index: false, // Without 'index: false' this will server the index.html files inside
      redirect: false, // Without 'redirect: false' this will redirect URLs to existent directories
      maxAge: 86400000, // cache forever
    })
  );
}

// The page's address, for the Open Graph tags (partials/head.html)
documentation.use((req, res, next) => {
  res.locals.canonicalURL =
    config.protocol + config.host + req.originalUrl.split("?")[0];
  next();
});

// Pages whose first paragraph doesn't describe them: the lists, and
// Pricing, whose first paragraph is the refund note
const DESCRIPTIONS = new Map([
  [
    "/templates",
    "Templates for your Blot site: blogs, portfolios, documentation, magazines and more, each ready to customize.",
  ],
  [
    "/how/tools",
    "Tools that work well with Blot: text editors, analytics, comments, newsletters and more.",
  ],
  ["/contact", "How to reach the people who make Blot."],
  [
    "/developers",
    "A reference for people building Blot templates: the template engine and what it gives each view.",
  ],
  ["/questions", "Questions people have asked about Blot, and the answers."],
]);

documentation.use((req, res, next) => {
  const description = DESCRIPTIONS.get(req.path.replace(/\/$/, "") || "/");
  if (typeof description === "string") res.locals.description = description;
  next();
});

documentation.get("/pricing", (req, res, next) => {
  const { price, annualPrice } = req.app.locals;
  res.locals.description = `Blot costs ${price} per month per site, or ${annualPrice} per year. Hosting, every template, a custom domain and support are included.`;
  next();
});

// Any other page with no description of its own gets its first
// paragraph's, not the homepage's (partials/head.html)
documentation.use(require("./page-description"));

documentation.get("/contact", (req, res, next) => {
  res.locals.fullWidth = true;
  next();
});

documentation.get(
  ["/about", "/how/configure", "/templates", "/questions"],
  (req, res, next) => {
    res.locals["hide-on-this-page"] = true;
    next();
  }
);

documentation.use(require("./selected"));

// The other public pages put the documentation's layout inside too, as
// Pricing does (css/public-pages.css): the title in the left column, so
// no breadcrumbs over it
documentation.get(
  [
    "/about",
    "/about/{*splat}",
    "/contact",
    "/terms",
    "/privacy",
    "/updates",
    "/updates/{*splat}",
    "/questions",
    "/questions/{*splat}",
    "/discover/people",
    "/discover/people/:category",
    "/templates/fonts",
  ],
  (req, res, next) => {
    res.locals.mainClass = "home-content";
    res.locals.hidebreadcrumbs = true;
    next();
  }
);

// The uptime and response times on the hosting guide, from updown.io
// (hosting-stats/build.js)
documentation.get("/how/configure/hosting", require("./hosting-stats"));

// The video thumbnail (partials/video-thumbnail.html) on the homepage and the
// documentation page
documentation.get(["/", "/how"], require("./home-video"));

// The homepage lists the latest finished work, as the Updates page does
documentation.get(
  "/",
  require("./tools/git-commits").middleware,
  require("./featured"),
  home
);

// The old examples page, the featured sites with their profession filters,
// is at /discover/people
documentation.get(["/examples", "/examples/:category"], (req, res) => {
  const category = req.params.category;
  res.redirect(
    301,
    "/discover/people" + (category ? "/" + encodeURIComponent(category) : "")
  );
});

// Not cached by the proxy (proxy/config/blot-site.conf): it changes
// whenever the maintainer adds a post or a site turns Discover off
documentation.get("/discover", require("./featured"), require("./discover"));

documentation.get("/discover/people", require("./featured"), (req, res) => {
  res.locals.title = "People - Discover";
  res.render("discover-people");
});

documentation.get(
  "/discover/people/:category",
  require("./featured"),
  require("./featured/filterByCategory")
);

// The template lists (templates/template-list.html) and the pricing page are
// as wide as the homepage: its main class drops the documentation's side
// padding (css/home.css). Pricing puts the documentation's layout inside,
// as Discover does, whose margins give the gutters.
documentation.get(
  [
    "/templates",
    "/templates/for-:type",
    "/templates/search/:query",
    "/pricing",
  ],
  (req, res, next) => {
    res.locals.mainClass = "home-content";
    next();
  }
);

// The pages documentation/build/templates.js builds leave the host in their
// links to the demo sites and the CDN for the served page to fill in, since
// the build runs in the image build, which doesn't know it
documentation.use("/templates", (req, res, next) => {
  res.locals.host = config.host;
  next();
});

documentation.get("/templates", (req, res) => {
  res.render("templates/index");
});

// Route params and paths become view names, which res.render resolves on
// disk. The proxy passes '../' through and Express decodes %2F in params.
const SAFE_VIEW_NAME = /^[\w-]+$/;
const isSafeViewPath = (view) =>
  !view.includes("\\") &&
  view.split("/").every((part) => part !== ".." && part !== ".");

documentation.get("/templates/for-:type", (req, res, next) => {
  if (!SAFE_VIEW_NAME.test(req.params.type)) return next();
  res.locals.hidebreadcrumbs = true;
  const view = `templates/for-${req.params.type}/index`;
  res.render(view, (err, html) => {
    if (err) return next();
    res.send(html);
  });
});

documentation.get("/templates/search", require("./templates-search"));

documentation.get("/templates/search/:query", async (req, res, next) => {
  try {
    const {
      loadTemplates,
      categories,
      withLoading,
    } = require("./build/templates");
    const { rank } = require("./templates-search");

    const query = req.params.query || "";
    const ranked = rank(query);
    const rankedSlugs = ranked.map((r) => r.slug);

    const allTemplates = await loadTemplates();
    const bySlug = new Map(allTemplates.map((t) => [t.slug, t]));

    res.locals.title = `“${query}” - Templates`;
    res.locals.hidebreadcrumbs = true;
    res.locals.searchQuery = query;
    res.locals.categories = categories;
    res.locals.allTemplates = withLoading(
      rankedSlugs.map((slug) => bySlug.get(slug)).filter(Boolean)
    );

    res.render("templates/search");
  } catch (err) {
    next(err);
  }
});

documentation.get("/templates/:template", (req, res, next) => {
  if (!SAFE_VIEW_NAME.test(req.params.template)) return next();
  // A path that isn't a template (/templates/fonts) goes on with the
  // layout it came with, not the template pages' full-screen one
  const layout = res.locals.layout;
  res.locals.layout = "partials/layout-full-screen";
  const view = `templates/${req.params.template}/index`;
  res.render(view, (err, html) => {
    if (err) {
      // Unset, the app's default (site/views.js) applies again
      if (layout === undefined) delete res.locals.layout;
      else res.locals.layout = layout;
      return next();
    }
    res.send(html);
  });
});

documentation.use("/templates/fonts", require("./fonts"));

documentation.use("/developers", require("./developers"));

documentation.get("/sitemap.xml", require("./sitemap"));

// sitemap.html is the XML view above, which would otherwise be served
// as a blank page at /sitemap
documentation.get("/sitemap", (req, res) => res.redirect(301, "/sitemap.xml"));

documentation.use("/about", require("./about.js"));

documentation.use("/updates", require("./updates"));

documentation.use("/questions", require("./questions"));

function trimLeadingAndTrailingSlash(str) {
  if (!str) return str;
  if (str[0] === "/") str = str.slice(1);
  if (str[str.length - 1] === "/") str = str.slice(0, -1);
  return str;
}

documentation.use(function (req, res, next) {
  res.locals["show-main-section-right"] =
    (res.locals.selected && res.locals.selected.how === "selected") ||
    res.locals["show-toc"];
  res.locals["show-toc-or-on-this-page"] =
    res.locals["show-toc"] || res.locals["show-on-this-page"];
  next();
});

documentation.use(function (req, res, next) {
  const view = trimLeadingAndTrailingSlash(req.path) || "index";

  if (require("path").extname(view) || !isSafeViewPath(view)) {
    return next();
  }

  res.render(view, (err, html) => {
    if (err) return next(err);
    res.send(trailTitle(html));
  });
});

documentation.use((err, req, res, next) => {
  if (err && err.message.startsWith("Failed to lookup view")) return next();
  next(err);
});

// Will redirect old broken links
documentation.use(redirector);

// Missing page
documentation.use(function (req, res, next) {
  const err = new Error("Page not found");
  err.status = 404;
  next(err);
});

// Redis unreachable: 503, which the proxy does not cache. The handler
// below would return a 400, which it caches for a year.
documentation.use(require("helper/redisUnavailable").redisUnavailableHandler);

// Some kind of other error
// jshint unused:false
documentation.use(function (err, req, res, next) {
  res.locals.code = { error: true };

  if (config.environment === "development") {
    res.locals.error = { stack: err.stack };
  }

  res.locals.layout = "";
  res.status(err.status || 400);
  res.render("error");
});

module.exports = documentation;
