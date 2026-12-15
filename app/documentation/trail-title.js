// The documentation's breadcrumb trail (partials/documentation-layout.html)
// is the page's visible title, so its last crumb takes the page's own h1
// text rather than the label selected.js makes from the URL, which can be
// shorter. The h1 is only known once the view has rendered.

const CRUMB =
  /(<nav class="trail documentation-trail"[\s\S]*?<li aria-current="page"><span class="truncate">)[^<]*(<\/span>)/;
const H1 = /<main\b[^>]*>[\s\S]*?<h1\b[^>]*>([\s\S]*?)<\/h1>/;

module.exports = function trailTitle(html) {
  const h1 = html.match(H1);
  if (!h1) return html;

  // (the h1's text, already escaped, without any tags inside it)
  let text = h1[1];
  let previous;
  do {
    previous = text;
    text = text.replace(/<[^>]*>/g, "");
  } while (text !== previous);
  // Any "<" or ">" left over shows as text, never as markup
  text = text.replace(/</g, "&lt;").replace(/>/g, "&gt;").trim();
  if (!text) return html;

  return html.replace(CRUMB, (match, before, after) => before + text + after);
};
