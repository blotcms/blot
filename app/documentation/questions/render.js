const he = require("he");
const hljs = require("highlight.js");
const cheerio = require("cheerio");
const { marked } = require("marked");

module.exports = function render(input) {
  try {
    const parsed = marked.parse(input);
    const sanitized = sanitizeHTML(parsed);
    return highlight(sanitized);
  } catch (e) {
    console.error(e);
    // The body is printed unescaped, so on failure show it as plain text
    const text = String(input || "");
    return { body: "<p>" + he.encode(text) + "</p>", summary: text };
  }
};

function highlight(html) {
  const $ = cheerio.load(html, null, false);

  $("pre code").each(function () {
    try {
      const lang = $(this).attr("class").split("language-")[1];
      if (!lang) return;
      let code = $(this).text();
      code = he.decode(code);

      // For some reason highlight
      // doesn't play nicely with already-decoded
      // apostrophes like ' &#84; etc...

      const highlighted = hljs.highlight(lang, code).value;

      $(this).html(highlighted).addClass("hljs").addClass(lang);
    } catch (e) {}
  });

  return { body: removeXMLInvalidChars($.html()), summary: $.text() };
}

// Question bodies are written by any signed-in customer and shown on the
// same origin as the dashboard, so only the markup Markdown produces is
// kept. Anything else is unwrapped, keeping its text, except the elements
// below, which go with everything inside them.
const ALLOWED = {
  a: ["href", "title"],
  abbr: ["title"],
  b: [],
  blockquote: [],
  br: [],
  caption: [],
  cite: [],
  code: ["class"],
  dd: [],
  del: [],
  details: ["open"],
  div: [],
  dl: [],
  dt: [],
  em: [],
  figcaption: [],
  figure: [],
  h1: [],
  h2: [],
  h3: [],
  h4: [],
  h5: [],
  h6: [],
  hr: [],
  i: [],
  img: ["src", "alt", "title", "width", "height"],
  input: ["type", "checked", "disabled"],
  ins: [],
  kbd: [],
  li: [],
  mark: [],
  ol: ["start"],
  p: [],
  pre: [],
  q: [],
  s: [],
  samp: [],
  small: [],
  span: [],
  strong: [],
  sub: [],
  summary: [],
  sup: [],
  table: [],
  tbody: [],
  td: ["align", "colspan", "rowspan"],
  tfoot: [],
  th: ["align", "colspan", "rowspan"],
  thead: [],
  tr: [],
  u: [],
  ul: [],
  var: [],
};

const DROPPED = new Set([
  "applet",
  "audio",
  "base",
  "canvas",
  "embed",
  "frame",
  "frameset",
  "head",
  "iframe",
  "link",
  "math",
  "meta",
  "noembed",
  "noframes",
  "noscript",
  "object",
  "option",
  "optgroup",
  "param",
  "portal",
  "script",
  "select",
  "source",
  "style",
  "svg",
  "template",
  "textarea",
  "title",
  "track",
  "video",
]);

const URL_ATTRIBUTES = new Set(["href", "src"]);
const ALLOWED_SCHEMES = new Set(["http", "https", "mailto"]);

function sanitizeHTML(html) {
  const $ = cheerio.load(html, null, false);
  clean($, $.root()[0]);
  return $.html();
}

function clean($, parent) {
  for (const node of [...(parent.children || [])]) {
    if (node.type === "text") continue;

    if (node.type !== "tag") {
      // Comments, CDATA and the like
      $(node).remove();
      continue;
    }

    const name = node.name.toLowerCase();

    if (DROPPED.has(name)) {
      $(node).remove();
      continue;
    }

    clean($, node);

    if (!ALLOWED[name]) {
      $(node).replaceWith(node.children || []);
      continue;
    }

    if (
      name === "input" &&
      (node.attribs.type || "").toLowerCase() !== "checkbox"
    ) {
      $(node).remove();
      continue;
    }

    for (const attr of Object.keys(node.attribs || {})) {
      if (!allowedAttribute(name, attr, node.attribs[attr])) {
        $(node).removeAttr(attr);
      }
    }

    // Task list checkboxes are only ever shown
    if (name === "input") $(node).attr("disabled", "");
  }
}

function allowedAttribute(name, attr, value) {
  attr = attr.toLowerCase();

  if (!ALLOWED[name].includes(attr)) return false;

  if (URL_ATTRIBUTES.has(attr)) return safeURL(value);

  if (attr === "class") return /^language-[\w+#.-]+$/.test(value);

  if (attr === "align") return /^(left|right|center)$/i.test(value);

  if (["start", "colspan", "rowspan", "width", "height"].includes(attr))
    return /^\d{1,5}$/.test(value);

  return true;
}

// Only web and email links, or links within the site. Browsers ignore
// whitespace and control characters in a URL's scheme, so this does too.
function safeURL(value) {
  // eslint-disable-next-line no-control-regex -- control characters are what it strips
  const normalized = String(value).replace(/[\u0000- \u007F-\u009F]/g, "");
  const scheme = normalized.match(/^([^/?#]*?):/);
  if (!scheme) return true;
  return ALLOWED_SCHEMES.has(scheme[1].toLowerCase());
}

// Removes everything forbidden by XML 1.0 specifications,
// plus the unicode replacement character U+FFFD
function removeXMLInvalidChars(string) {
  const regex =
    // eslint-disable-next-line no-control-regex
    /((?:[\0-\x08\x0B\f\x0E-\x1F\uFFFD\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]))/g;
  return string.replace(regex, "");
}

module.exports.sanitizeHTML = sanitizeHTML;
