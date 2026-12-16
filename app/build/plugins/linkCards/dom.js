const he = require("he");
const assets = require("../../../storage/assets");

// Block-level elements a link card can be dropped straight into. A link whose
// wrapping <p> is just the link is handled separately (the <p> is replaced).
const FLOW_CONTENT_HOSTS = new Set([
  "li",
  "td",
  "div",
  "dd",
  "blockquote",
  "section",
  "figure",
]);

function buildCardHTML(href, metadata, options = {}) {
  const safeHref = escapeAttribute(href);
  const pieces = [];

  const imageMarkup = buildImageMarkup(metadata, options.blogID);
  const iconMarkup = buildIconMarkup(metadata, options.blogID);
  if (imageMarkup) {
    pieces.push(`<span class="link-card__thumbnail">${imageMarkup}</span>`);
  }

  const title = metadata.title || metadata.siteName || href;
  const description = metadata.description || "";
  const displayURL = metadata.siteName || formatDisplayURL(href);

  const text = [];

  if (title) {
    text.push(`<span class="link-card__title">${escapeHTML(title)}</span>`);
  }

  if (description) {
    text.push(
      `<span class="link-card__description">${escapeHTML(description)}</span>`
    );
  }

  const urlMarkup = buildURLMarkup(displayURL, iconMarkup);
  if (urlMarkup) {
    text.push(urlMarkup);
  }

  pieces.push(`<span class="link-card__content">${text.join("")}</span>`);

  // Carry over target="_blank" if the externalLinks plugin (which runs first)
  // set it on the original anchor, so enabling "open external links in a new
  // tab" still works for links that became cards.
  const targetAttr = options.target
    ? ` target="${escapeAttribute(options.target)}"`
    : "";

  const anchor = `<a class="link-card__anchor" href="${safeHref}"${targetAttr} rel="noopener noreferrer">${pieces.join(
    ""
  )}</a>`;

  // A <div> and <span>s rather than <article>, <h3> and <p>, which templates
  // style for posts and headings. The layout is the template's to choose, in
  // CSS (public.css), so it can change without rebuilding the entries.
  return `<div class="link-card">${anchor}</div>`;
}

function replaceWithCard($, el, html) {
  const $el = $(el);
  const text = textContent($el.text());

  // A card's <div> cannot live inside a <p> (or an inline wrapper inside one),
  // so when the link sits in a paragraph that contains nothing but the link,
  // replace the whole paragraph. closest() rather than parent() so a link
  // wrapped in <em>/<strong> is still handled.
  const paragraph = $el.closest("p");

  if (paragraph.length && onlyLink($, paragraph, el, text)) {
    paragraph.replaceWith(html);
  } else {
    $el.replaceWith(html);
  }
}

function shouldTransform($, el, options) {
  const href = $(el).attr("href");
  const text = $(el).text();

  if (!href || !text) return false;
  if ($(el).children().length) return false;

  const normalizedHref = textContent(href);
  const normalizedText = textContent(text);

  if (normalizedHref !== normalizedText) return false;

  if (!/^https?:\/\//i.test(href)) return false;

  // A URL with credentials in it is a common trick for slipping an internal
  // host past a check, and has no place on a card
  try {
    const parsed = new URL(href);
    if (parsed.username || parsed.password) return false;
  } catch (err) {
    return false;
  }

  if (!isExternal(href, options)) return false;

  // A link card is flow content and replaceWithCard() needs a block-level
  // element to stand in for. Accept only the shapes Blot's Markdown produces
  // for "a link on its own line": an anchor whose surrounding paragraph is
  // just the link (that <p> gets replaced - covers **url** / *url* wrappers
  // too), or an anchor that is the entire content of a list item, table
  // cell, div, blockquote, etc. A bare URL in a heading, or an inline-wrapped
  // link with no paragraph around it, is rejected so we never emit
  // <h1><div class="link-card">… or <p><div class="link-card">…
  const paragraph = $(el).closest("p");
  if (paragraph.length) {
    return onlyLink($, paragraph, el, normalizedText);
  }

  const host = $(el).parent();
  const hostName = host.length ? (host[0].name || "").toLowerCase() : "";
  if (
    FLOW_CONTENT_HOSTS.has(hostName) &&
    onlyLink($, host, el, normalizedText)
  ) {
    return true;
  }

  return false;
}

// Whether a paragraph holds the link and nothing else: no other text, and no
// element but the link and what wraps it (<em>, <strong>), so replacing the
// paragraph with the card can't drop an image or a line break beside it
function onlyLink($, paragraph, el, text) {
  if (textContent(paragraph.text()) !== text) return false;

  // A link with elements inside it never becomes a card (shouldTransform)
  const wrappers = $(el).parentsUntil(paragraph).toArray();
  return paragraph
    .find("*")
    .toArray()
    .every((node) => node === el || wrappers.includes(node));
}

// The stored sizes of an image (images.js), from narrowest to widest. A card
// cached before the sizes were stored as a list has one { path, ... }.
function storedSizes(value) {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list.filter((image) => image && typeof image.path === "string");
}

// The widths the image is shown at when the browser can't measure it
// (sizes="auto" needs loading="lazy" and is ignored where unsupported): the
// width of a post's column, or of the screen on a phone. A template that
// shows it narrower, beside the text, gets "auto"'s measurement in browsers
// that have it, and the larger file in those that don't.
const IMAGE_SIZES_ATTRIBUTE = "auto, (max-width: 700px) 100vw, 700px";

function buildImageMarkup(metadata, blogID) {
  const sizes = storedSizes(metadata.image);
  if (!sizes.length || !blogID) return "";

  const url = (image) => escapeAttribute(assets.url(blogID, image.path));
  const widest = sizes[sizes.length - 1];
  const attrs = [`src="${url(sizes[0])}"`];

  if (sizes.length > 1 && sizes.every((image) => isDimension(image.width))) {
    attrs.push(
      `srcset="${sizes.map((image) => url(image) + " " + image.width + "w").join(", ")}"`,
      `sizes="${IMAGE_SIZES_ATTRIBUTE}"`
    );
  }

  attrs.push('alt=""', 'loading="lazy"');

  if (isDimension(widest.width) && isDimension(widest.height)) {
    attrs.push(`width="${widest.width}"`, `height="${widest.height}"`);
  }

  return `<img ${attrs.join(" ")}>`;
}

function isDimension(value) {
  return Number.isInteger(value) && value > 0;
}

function buildIconMarkup(metadata, blogID) {
  const sizes = storedSizes(metadata.icon);
  if (!sizes.length || !blogID) return "";

  return `<img class="link-card__icon" src="${escapeAttribute(
    assets.url(blogID, sizes[sizes.length - 1].path)
  )}" alt="">`;
}

function buildURLMarkup(displayURL, iconMarkup) {
  const content = [];

  if (iconMarkup) {
    content.push(iconMarkup);
  }

  const text = escapeHTML(displayURL);
  if (text) {
    content.push(`<span class="link-card__url-text">${text}</span>`);
  }

  if (content.length === 0) {
    return "";
  }

  return `<span class="link-card__url">${content.join("")}</span>`;
}

function isExternal(href, options) {
  try {
    const url = new URL(href);
    if (!url.hostname) return false;

    const ignored = new Set();

    if (options.domain) {
      try {
        ignored.add(new URL(options.domain).hostname || options.domain);
      } catch (err) {
        ignored.add(options.domain);
      }
    }

    if (options.baseURL) {
      try {
        ignored.add(new URL(options.baseURL).hostname);
      } catch (err) {}
    }

    return !ignored.has(url.hostname);
  } catch (err) {
    return false;
  }
}

function textContent(str) {
  return (str || "")
    .replace(/\s+/g, " ")
    .replace(/\u00a0/g, " ")
    .trim();
}

function formatDisplayURL(href) {
  try {
    const url = new URL(href);
    const hostname = url.hostname;
    return hostname.startsWith("www.") ? hostname.slice(4) : hostname;
  } catch (err) {
    return href;
  }
}

function escapeHTML(str) {
  return he.encode(String(str || ""), {
    useNamedReferences: true,
  });
}

function escapeAttribute(str) {
  return he
    .encode(String(str || ""), {
      useNamedReferences: true,
    })
    .replace(/"/g, "&quot;");
}

module.exports = {
  buildCardHTML,
  replaceWithCard,
  shouldTransform,
};
