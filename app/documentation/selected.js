var titleFromSlug = require("helper/titleFromSlug");

var TITLES = {
  how: "Documentation",
  terms: "Terms of use",
  privacy: "Privacy policy",
  posts: "Files and posts",
  sync: "Sync folder",
  org: "Org Mode",
  configure: "Set up site",
  "google-drive": "Google Drive",
  "sub-folders": "Subfolders",
  "google-docs": "Google Docs",
  icloud: "iCloud",
  cv: "CV",
  discover: "Discover",
  markdown: "Markdown",
  math: "Math",
  "word-documents": "Word Documents",
  html: "HTML",
  "how-blot-works": "How Blot works",
  mustache: "Template language",
  ask: "Ask a question",
  urls: "URL format",
  "hard-stop-start-ec2-instance": "How to stop and start an EC2 instance",
  who: "Who uses Blot?",
  tools: "Tools",
  developers: "Developers",
  "working-with-ai": "Working with AI",
  troubleshooting: "Troubleshooting",
  "json-feed": "JSON feed",
  "posts-tagged": "A page with posts with a particular tag",
  ifttt: "IFTTT",
  soundcloud: "SoundCloud",
  youtube: "YouTube",
  blot: "Blot export",
  wordpress: "WordPress",
  squarespace: "Squarespace",
  blogger: "Blogger",
  arena: "Are.na",
};

module.exports = function (req, res, next) {
  res.locals.breadcrumbs = require("url")
    .parse(req.url)
    .pathname.split("/")
    .filter((slug) => slug !== "")
    .map(function (slug, i, arr) {
      return {
        label: TITLES[slug] || titleFromSlug(slug),
        url: "/" + arr.slice(0, i + 1).join("/"),
        first: i === 0,
        last: i === arr.length - 1,
      };
    });

  if (req.url === "/") {
    res.locals.breadcrumbs = [];
  }

  if (res.locals.breadcrumbs.length < 2) res.locals.hidebreadcrumbs = true;

  res.locals.base = "";
  res.locals.selected = {};
  var url = require("url").parse(req.originalUrl).pathname;

  // Trim trailing slash from the URL before working out which
  // slugs to set as selected. This ensures that the following url
  // https://blot.im/how/ will set {{publishingIndex}} as selected
  if (url.length > 1 && url.slice(-1) === "/") url = url.slice(0, -1);

  var slugs = url.split("/");

  slugs.forEach(function (slug) {
    res.locals.selected[slug] = "selected";
  });

  res.locals.selected[slugs[slugs.length - 1] + "Index"] = "selected";

  // Handle index page of site.
  if (req.originalUrl === "/") res.locals.selected.index = "selected";

  // The header's section links (partials/navigation.html): the current
  // section's link carries aria-current (a whole element in the partial,
  // since a Mustache section can't sit inside a tag)
  res.locals.current = {};
  ["templates", "how", "about", "pricing", "discover", "contact"].forEach(
    function (section) {
      if (res.locals.selected[section]) res.locals.current[section] = true;
    }
  );

  // The Updates page (/updates) is part of About
  if (res.locals.selected.updates) res.locals.current.about = true;

  // A plain value for the layout's <body class>
  res.locals.bodyClass = res.locals.selected.watch ? "watch-page" : "";

  let slug = slugs.pop() || "Blot";
  let title = TITLES[slug] || titleFromSlug(slug);
  res.locals.title = title;

  next();
};
