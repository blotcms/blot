// Each public page's meta description (partials/head.html). A page that
// sets none gets Blot's, which made every inner page describe the
// homepage, so once the page has rendered, its first paragraph of running
// text in the article stands in for Blot's.
const cheerio = require("cheerio");

const DEFAULT =
  "Blot turns a folder into a website. Write in your favorite text editor or word processor and Blot publishes it.";
const MIN = 40;
const MAX = 160;
const PARAGRAPH = /<p\b[^>]*>[\s\S]*?<\/p>/g;

function firstParagraph(html) {
  let start = html.indexOf('class="documentation-article');
  if (start === -1) start = html.indexOf("<main");
  if (start === -1) return null;
  // Not the footer's "Updated … Started …"
  let end = html.indexOf("<footer", start);
  if (end === -1) end = html.length;

  for (const [p] of html.slice(start, end).matchAll(PARAGRAPH)) {
    const text = cheerio
      .load(p, null, false)
      .text()
      .replace(/\s+/g, " ")
      .trim();
    if (text.length >= MIN) return text;
  }

  return null;
}

function shorten(text) {
  if (text.length <= MAX) return text;
  const cut = text.slice(0, MAX - 1);
  return cut.slice(0, cut.lastIndexOf(" ")).replace(/[,;:.]$/, "") + "…";
}

function escape(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function pageDescription(html) {
  if (!html.includes(`content="${DEFAULT}"`)) return html;
  const text = firstParagraph(html);
  if (!text) return html;
  return html
    .split(`content="${DEFAULT}"`)
    .join(`content="${escape(shorten(text))}"`);
}

// For the documentation router: every HTML page it sends
module.exports = function (req, res, next) {
  const send = res.send.bind(res);
  res.send = (body) => {
    if (typeof body === "string" && body.includes("<main")) {
      body = pageDescription(body);
    }
    return send(body);
  };
  next();
};

module.exports.pageDescription = pageDescription;
module.exports.DEFAULT = DEFAULT;
