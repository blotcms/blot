// Org's own links to other files and to headings, as pandoc leaves them:
//
//   [[file:other.org][Other]]         <a href="other.org">Other</a>
//   [[file:other.org]]                <a href="other.org">file:other.org</a>
//   [[file:/Posts/other.org]]         <a href="file:///Posts/other.org">...
//   [[file:other.org::*Heading]]      <a href="other.org::*Heading">...
//   [[*Heading][text]]                <span class="spurious-link"
//                                       target="*Heading"><em>text</em></span>
//
// A link to another .org file is marked for the wikilinks plugin, which turns
// it into the post's URL and rebuilds this post when that file changes, as it
// does for [[Other]] in Markdown. A search after :: becomes the heading's
// anchor (*Heading or #custom-id), carried in data-wikilink-fragment, and any
// other search (text, a line number) is dropped. A link to a heading in this
// post becomes a link to its anchor.

const ORG_EXTENSION = /\.org$/i;

// The id pandoc gives a heading (its auto_identifiers extension): punctuation
// other than _ - . dropped, spaces to hyphens, lower case, nothing before the
// first letter
function headingId(text) {
  const id = text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[^\p{L}\p{N}_\-. ]/gu, "")
    .replace(/ /g, "-")
    .toLowerCase()
    .replace(/^[^\p{L}]+/u, "");

  return id || "section";
}

// '#custom-id' or '*Heading' to an anchor, anything else to none
function searchToFragment(search) {
  if (search.startsWith("#") && search.length > 1) return search;
  if (search.startsWith("*") && search.length > 1)
    return "#" + headingId(search.slice(1));
  return "";
}

function rewriteFileLinks($) {
  $("a[href]").each(function () {
    const $link = $(this);
    const original = $link.attr("href");

    let href = original;

    // file:/Posts/other.org: pandoc writes the absolute path as a file URL,
    // and in a site's folder an absolute path starts at the folder
    if (href.startsWith("file:///")) href = href.slice("file://".length);

    const searchIndex = href.indexOf("::");
    const search = searchIndex === -1 ? "" : href.slice(searchIndex + 2);

    if (searchIndex > -1) href = href.slice(0, searchIndex);

    // URLs (any scheme), anchors and ~/ paths are not files in the folder
    if (!ORG_EXTENSION.test(href)) return;
    if (/^([a-z][a-z0-9+.-]*:|#|\?|~)/i.test(href)) return;

    // With no description, pandoc shows the link itself: show the href
    // instead, so the wikilinks plugin replaces it with the post's title
    const text = $link.text().trim();

    if (text === "file:" + original || text === original) $link.text(href);

    $link.attr("href", href);
    $link.attr("class", ["wikilink", $link.attr("class")].join(" ").trim());
    $link.attr("data-wikilink-marker", "org");

    const fragment = searchToFragment(search);

    if (fragment) $link.attr("data-wikilink-fragment", fragment);
  });
}

function rewriteHeadingLinks($) {
  $("span.spurious-link[target^='*']").each(function () {
    const $span = $(this);
    const heading = $span.attr("target").slice(1);
    const id = headingId(heading);

    const target = $("h1, h2, h3, h4, h5, h6")
      .filter((_, node) => $(node).attr("id") === id)
      .first();

    if (!target.length) return;

    // pandoc puts the description in <em>, and with none, the target
    const $em = $span.children("em");
    const inner = $em.length === 1 ? $em.html() : $span.html();
    const $link = $("<a></a>").attr("href", "#" + id);

    if (inner.replace(/\s+/g, " ").trim() === "*" + heading) {
      $link.text(heading);
    } else {
      $link.html(inner);
    }

    $span.replaceWith($link);
  });
}

module.exports = function rewriteLinks($) {
  rewriteFileLinks($);
  rewriteHeadingLinks($);
};

module.exports.headingId = headingId;
