const config = require("../config");
const trailTitle = require("./trail-title");
const pageTitle = require("./page-title");
const Express = require("express");
const redirector = require("./redirector");
const home = require("./home");
const { join } = require("path");

const documentation = Express.Router();

const VIEW_DIRECTORY = config.views_directory;

// One address per page, for search engines: /pricing/, /Pricing and
// /index.html each redirect to the page's own address, its query kept.
// Only the documentation's own sections are lowercased: elsewhere a path
// can hold a token (/updates/cancel/...) or a tag as it was written.
const LOWERCASE =
  /^\/(templates|how|developers|about|pricing|contact|terms|privacy|watch)(\/|$)/i;

documentation.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  // Never a redirect to another host: "//example.com/" (or "/\")
  if (/^\/[/\\]/.test(req.path)) return next();
  let path = req.path;
  if (path === "/index.html") path = "/";
  if (path.length > 1) path = path.replace(/\/+$/, "") || "/";
  if (/[A-Z]/.test(path) && !/\.[a-z0-9]+$/i.test(path) && LOWERCASE.test(path))
    path = path.toLowerCase();
  if (path === req.path) return next();
  const query = req.originalUrl.indexOf("?");
  // On this site's own host, whatever the path holds
  res.redirect(
    301,
    config.protocol +
      config.host +
      path +
      (query === -1 ? "" : req.originalUrl.slice(query))
  );
});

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

// The page's address, for its canonical link and the Open Graph tags
// (partials/head.html): without the query, so /templates?ref=x names
// /templates
documentation.use((req, res, next) => {
  res.locals.canonicalURL = config.protocol + config.host + req.path;
  next();
});

// The picture a shared link shows (og:image, partials/head.html), drawn by
// scripts/documentation/render-link-cards.js: a template's page shows its
// screenshot, a sync guide its illustration, a tool's page the tool's logo
// in that illustration, and every other page the
// homepage's video thumbnail
const SYNC_CLIENTS = {
  dropbox: "Dropbox",
  "google-drive": "Google Drive",
  icloud: "iCloud",
  git: "Git",
  github: "GitHub",
};
const linkCardExists = new Map();
const hasLinkCard = (name) => {
  if (!linkCardExists.has(name))
    linkCardExists.set(
      name,
      require("fs").existsSync(
        join(config.views_directory, "images/link-cards", name + ".jpg")
      )
    );
  return linkCardExists.get(name);
};

// A tool's name, the first heading of its page (views/how/tools/<category>/
// <tool>.html), for its picture's alt text
const toolNames = new Map();
const toolName = (slug) => {
  if (!toolNames.has(slug)) {
    const fs = require("fs");
    const directory = join(__dirname, "../views/how/tools");
    let name = null;
    for (const category of fs.readdirSync(directory)) {
      const file = join(directory, category, slug + ".html");
      if (!fs.existsSync(file)) continue;
      const heading = fs.readFileSync(file, "utf8").match(/<h1>([^<]+)<\/h1>/);
      if (heading) name = heading[1].trim();
      break;
    }
    toolNames.set(slug, name);
  }
  return toolNames.get(slug);
};

documentation.use(async (req, res, next) => {
  res.locals.linkCard = "blot";
  res.locals.linkCardAlt =
    "A folder of files beside the website made from them";

  const sync = req.path.match(/^\/how\/sync\/([a-z-]+)$/);
  if (sync && SYNC_CLIENTS[sync[1]] && hasLinkCard("sync-" + sync[1])) {
    res.locals.linkCard = "sync-" + sync[1];
    res.locals.linkCardAlt = `${SYNC_CLIENTS[sync[1]]} and a folder, kept in sync`;
    return next();
  }

  const tool = req.path.match(/^\/how\/tools\/([a-z0-9-]+)$/);
  if (tool && hasLinkCard("tool-" + tool[1])) {
    const name = toolName(tool[1]);
    if (name) {
      res.locals.linkCard = "tool-" + tool[1];
      res.locals.linkCardAlt = `The ${name} logo beside a folder`;
      return next();
    }
  }

  const template = req.path.match(/^\/templates\/([a-z0-9-]+)$/);
  if (template && template[1] !== "blot" && hasLinkCard(template[1])) {
    try {
      const { loadTemplates } = require("./build/templates");
      const found = (await loadTemplates()).find(
        ({ slug }) => slug === template[1]
      );
      if (found) {
        res.locals.linkCard = found.slug;
        res.locals.linkCardAlt = `Screenshot of the ${found.name} template`;
      }
    } catch (e) {
      // The default picture stands
    }
  }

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
  [
    "/watch",
    "A short video introducing Blot, which turns a folder into a website.",
  ],
  [
    "/terms",
    "The terms of using Blot. You own what you publish and you can cancel at any time.",
  ],
]);

documentation.use((req, res, next) => {
  const description = DESCRIPTIONS.get(req.path.replace(/\/$/, "") || "/");
  if (typeof description === "string") res.locals.description = description;
  next();
});

documentation.get("/pricing", (req, res, next) => {
  const { price, annualPrice } = req.app.locals;
  res.locals.description = `Blot costs ${price} per month per site, or ${annualPrice} per year. Hosting, every template, a custom domain and support are included.`;
  // The plans as schema.org offers (./structured-data.js)
  const plans = require("../models/plans");
  const offer = (interval) => {
    const plan = plans.current(interval);
    return {
      "@type": "Offer",
      price: (plan.amount / 100).toFixed(2),
      priceCurrency: plan.currency.toUpperCase(),
      url: config.protocol + config.host + "/pricing",
    };
  };
  res.locals.schema = {
    "@type": "SoftwareApplication",
    name: "Blot",
    applicationCategory: "WebApplication",
    operatingSystem: "Web",
    offers: [offer("month"), offer("year")],
  };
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

// The page's schema.org markup, set as it renders
documentation.use(require("./structured-data"));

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
documentation.get(
  "/discover/feed.rss",
  require("./featured"),
  require("./discover-feed")
);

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
    "/templates/fonts",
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

// Views that are only ever rendered by a route, never pages of their own:
// the dashboard's (the redirector sends /dashboard/... to /sites/...),
// partials and the error pages. Served as pages they were blank or
// half-rendered, and search engines listed /dashboard/log-in.
const isPageView = (view) =>
  !view.startsWith("dashboard/") &&
  view !== "dashboard" &&
  !view.split("/").includes("partials") &&
  !/^error(-|$)/.test(view);

documentation.get("/templates/for-:type", (req, res, next) => {
  if (!SAFE_VIEW_NAME.test(req.params.type)) return next();
  res.locals.hidebreadcrumbs = true;
  const view = `templates/for-${req.params.type}/index`;
  res.render(view, (err, html) => {
    if (err) return next();
    res.send(pageTitle(html, res.locals));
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
    // A search is a page for whoever ran it, not for search engines, and
    // one that finds nothing is missing
    res.locals.noindex = true;
    if (!res.locals.allTemplates.length) res.status(404);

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
    res.send(pageTitle(html, res.locals));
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

  if (
    require("path").extname(view) ||
    !isSafeViewPath(view) ||
    !isPageView(view)
  ) {
    return next();
  }

  res.render(view, (err, html) => {
    if (err) return next(err);
    res.send(pageTitle(trailTitle(html), res.locals));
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
documentation.use(
  require("../helper/redisUnavailable").redisUnavailableHandler
);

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
