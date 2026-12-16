// The schema.org markup a public page carries for search engines
// (partials/head.html): the site's name and its maker on the homepage, the
// trail of sections above a page as a BreadcrumbList, and whatever a route
// adds to res.locals.schema (a question and its answers, ./questions). It
// is worked out as the page renders, once the routes have set their locals.
const config = require("../config");

const absolute = (path) => config.protocol + config.host + path;

function homepage() {
  const url = absolute("/");
  return [
    {
      "@type": "WebSite",
      name: "Blot",
      alternateName: config.host,
      url,
    },
    {
      "@type": "Organization",
      name: "Blot",
      url,
      logo: absolute("/web-app-manifest-512x512.png"),
      sameAs: ["https://github.com/blotcms/blot"],
    },
  ];
}

function breadcrumbs(crumbs, title) {
  return {
    "@type": "BreadcrumbList",
    itemListElement: crumbs.map((crumb, i) => ({
      "@type": "ListItem",
      position: i + 1,
      // The last is the page itself, named by its title
      name: crumb.last && title ? title : crumb.label,
      item: absolute(crumb.url),
    })),
  };
}

function build(locals) {
  const items = [];
  if (locals.homepage) items.push(...homepage());
  const crumbs = locals.breadcrumbs || [];
  if (crumbs.length > 1) items.push(breadcrumbs(crumbs, locals.title));
  if (locals.schema) items.push(...[].concat(locals.schema));
  if (!items.length) return "";

  const data =
    items.length === 1
      ? { "@context": "https://schema.org", ...items[0] }
      : { "@context": "https://schema.org", "@graph": items };

  return encode(data);
}

// JSON for a <script>: "</script>" in a question's text must not end it
function encode(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
}

// For the documentation router: sets structuredData just before each page
// renders
module.exports = function (req, res, next) {
  const render = res.render.bind(res);
  res.render = (view, options, callback) => {
    if (!res.locals.selected || !res.locals.selected.dashboard)
      res.locals.structuredData = build(res.locals);
    return render(view, options, callback);
  };
  next();
};

module.exports.build = build;
module.exports.encode = encode;
