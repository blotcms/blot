const titleFromSlug = require("../helper/titleFromSlug");

const TITLES = {
  how: "Documentation",
  terms: "Terms of use",
  privacy: "Privacy policy",
  posts: "Files and posts",
  sync: "Sync your folder",
  org: "Org Mode",
  configure: "Set up your site",
  "google-drive": "Google Drive",
  "sub-folders": "Subfolders",
  "google-docs": "Google Docs",
  icloud: "iCloud",
  github: "GitHub",
  onedrive: "OneDrive",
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
  who: "People who use Blot",
  tools: "Tools",
  developers: "Developers",
  "working-with-ai": "Use an AI assistant on a template",
  "dashboard-controls": "Add dashboard controls to a template",
  "seo-social-meta-tags": "SEO and social meta tags",
  password: "Password protection",
  "password-page": "Customize the password page",
  "convert-jekyll-template": "Convert a Jekyll template",
  "converting-jekyll-theme": "Converting the Jekyll theme",
  "teaser-more-tags": "Shorten post previews",
  "run-blot-locally": "Run Blot locally",
  "embed-file": "Embed a file",
  "group-posts-by-dates": "Group posts by date",
  "all-posts-with-a-tag": "Show posts with a tag",
  troubleshooting: "Troubleshooting",
  "json-feed": "JSON feed",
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
  let url = require("url").parse(req.originalUrl).pathname;

  // Trim trailing slash from the URL before working out which
  // slugs to set as selected. This ensures that the following url
  // https://blot.im/how/ will set {{publishingIndex}} as selected
  if (url.length > 1 && url.slice(-1) === "/") url = url.slice(0, -1);

  const slugs = url.split("/");

  slugs.forEach(function (slug) {
    res.locals.selected[slug] = "selected";
  });

  res.locals.selected[slugs[slugs.length - 1] + "Index"] = "selected";

  // The documentation and the developer guide share a layout, a sidebar
  // beside the page (partials/documentation-layout.html), each with its
  // own links
  res.locals.developerDocs = !!res.locals.selected.developers;
  // The sidebar's and Contents' names (partials/documentation-layout.html),
  // worked out here: sections inside an attribute don't survive the build
  res.locals.docsNavLabel = res.locals.developerDocs
    ? "Developers"
    : "Documentation";
  res.locals.docsLayout = !!res.locals.selected.how || res.locals.developerDocs;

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

  const slug = slugs.pop() || "Blot";
  const title = TITLES[slug] || titleFromSlug(slug);
  res.locals.title = title;
  // So ./page-title.js can tell a title made from the address from one a
  // route set
  res.locals.urlTitle = title;

  next();
};
