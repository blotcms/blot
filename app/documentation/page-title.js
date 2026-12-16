// Each page's <title> and Open Graph title, once the page has rendered.
// selected.js names a page after its address (/how/tools/ia-writer becomes
// "Ia writer"), which gives wrong names and the same title to pages in
// different sections. So a page whose title is still that name takes its
// h1 instead, followed by its section where that tells it apart:
// "Domain - Set up your site - Blot".
//
// A page the documentation build writes (templates, tools) can name its
// title and description itself, since it has no route to set them, in a
// comment the build puts at its top, which is taken out here:
//
//   <!--page-meta {"title":"Publish from iA Writer","description":"..."}-->

const { DEFAULT } = require("./page-description");
const { encode } = require("./structured-data");

const META = /<!--page-meta (\{[\s\S]*?\})-->\n?/;
const H1 = /<h1\b[^>]*>([\s\S]*?)<\/h1>/;
const TITLE = /<title>[\s\S]*?<\/title>/;
const OG_TITLE =
  /(<meta (?:property="og:title"|name="twitter:title") content=")[^"]*(")/g;

const config = require("../config");
const absolute = (path) => config.protocol + config.host + path;

const escape = (text) =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

// An element's text, its tags and entities as they were rendered
function text(html) {
  let result = html;
  let previous;
  do {
    previous = result;
    result = result.replace(/<[^>]*>/g, "");
  } while (result !== previous);
  // &amp; last, so "&amp;lt;" becomes "&lt;", never "<"
  return result
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function headingOf(html) {
  const main = html.indexOf("<main");
  const h1 = html.slice(main === -1 ? 0 : main).match(H1);
  return h1 ? text(h1[1]) : "";
}

function fromHeading(heading, locals) {
  if (!heading) return null;

  // Its section, the crumb above it, unless the heading already says it
  const crumbs = locals.breadcrumbs || [];
  const section = crumbs.length > 1 ? crumbs[crumbs.length - 2].label : "";
  if (!section || heading.toLowerCase().includes(section.toLowerCase()))
    return heading;
  return heading + " - " + section;
}

module.exports = function pageTitle(html, locals = {}) {
  let meta = {};
  const comment = html.match(META);
  if (comment) {
    html = html.replace(META, "");
    try {
      meta = JSON.parse(comment[1]);
    } catch (e) {
      meta = {};
    }
  }

  const automatic = locals.title === locals.urlTitle;
  const heading = automatic || meta.title ? headingOf(html) : "";
  const title = meta.title || (automatic && fromHeading(heading, locals));

  // The breadcrumbs' last item (./structured-data.js) is the page, named
  // by its heading rather than its address
  const crumbs = locals.breadcrumbs || [];
  const last = crumbs[crumbs.length - 1];
  if (heading && last && crumbs.length > 1) {
    const before = encode({ name: locals.title }).slice(1, -1);
    const after = encode({ name: heading }).slice(1, -1);
    const item = encode({ item: absolute(last.url) }).slice(1, -1);
    html = html.split(before + "," + item).join(after + "," + item);
  }

  if (title) {
    const suffix = locals.hide_title_suffix ? "" : " - Blot";
    html = html
      .replace(TITLE, () => "<title>" + escape(title) + suffix + "</title>")
      .replace(
        OG_TITLE,
        (match, before, after) => before + escape(title) + after
      );
  }

  // Blot's description, which partials/head.html falls back to, gives way
  // to the page's own
  if (meta.description && html.includes(`content="${DEFAULT}"`))
    html = html
      .split(`content="${DEFAULT}"`)
      .join(`content="${escape(meta.description)}"`);

  return html;
};

// For the build: the comment a page carries its title and description in
module.exports.comment = (meta) =>
  "<!--page-meta " +
  JSON.stringify(meta)
    // Nothing that ends the comment, or that Mustache reads when the page
    // is rendered again as it's served
    .replace(/--/g, "-\\u002d")
    .replace(/{{/g, "{\\u007b")
    .replace(/}}/g, "}\\u007d") +
  "-->\n";
