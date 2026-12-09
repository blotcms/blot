// The fixed operations on HTML that came from a remote, untrusted source, for
// the jobs that run them in the jail: fetch.js (kind "html", which fetches a
// page and extracts from it) and parse-html.js (a post's HTML the importer
// already holds). Node never parses that markup itself.
//
// Every operation is named here. A caller picks one by name and never supplies
// a selector, a function or an option for the parser. What comes out is plain
// data: strings that are trimmed and length-capped, URLs that parse as http or
// https, lists that are capped. Markup that would cost too much to parse (too
// large, too many tags, too deeply nested) is a MarkupError, which the jobs
// answer as `meta.error`: a bad page is an answer, not a failure of the job.

const { extname } = require("path");

const MiB = 1024 * 1024;

// The most markup parsed at once, and the most tags in it (every "<", so
// closing tags count). Measured in a real jail, the worst patterns of 2 MiB of
// text, comment, script or one attribute (an inline base64 image) peak at
// about 220 MiB for the whole jail (Node, the parser and the Markdown
// converter loaded, the input and the output), and 30,000 tags (a few KB each
// between the parser and the Markdown converter) at about the same. A post over
// 2 MiB is almost always inline images, which the importers don't read from the
// HTML.
const MAX_HTML_BYTES = 2 * MiB;
const MAX_TAGS = 30 * 1000;
const MAX_ATTRIBUTES = 256;

// What a scan or a rewrite carries: URLs in a post, and the names they become
const MAX_URLS = 1000;
const MAX_URL_LENGTH = 2048;
const MAX_NAME_LENGTH = 512;

class MarkupError extends Error {}

// A page's own declared size for an embedded video, in pixels
const MAX_DIMENSION = 10 * 1000;

const SPACE = /[\t\n\f\r ]/;

// Why the markup can't be parsed within the jail's memory and time, if it
// can't: it is too big, has too many tags or a tag with too many attributes
// (parse5 takes 16s over 100,000 of them). One pass that reads each tag as the
// parser's tokenizer does, so a "<" or a ">" in a quoted value is not a tag.
function tooLarge(html) {
  if (Buffer.byteLength(html) > MAX_HTML_BYTES) return "markup is too large";

  const end = html.length;
  let tags = 0;
  for (let at = html.indexOf("<"); at !== -1; at = html.indexOf("<", at)) {
    if (++tags > MAX_TAGS) return "markup has too many tags";

    // Only a letter after "<" or "</" starts a tag; `<` + anything else is text
    let i = at + 1;
    if (html[i] === "/") i++;
    if (!/[A-Za-z]/.test(html[i] || "")) {
      at = at + 1;
      continue;
    }

    // The tag's name, then its attributes up to the ">"
    while (
      i < end &&
      !SPACE.test(html[i]) &&
      html[i] !== "/" &&
      html[i] !== ">"
    )
      i++;
    let attributes = 0;
    while (i < end) {
      while (i < end && (SPACE.test(html[i]) || html[i] === "/")) i++;
      if (i >= end) break;
      if (html[i] === ">") {
        i++;
        break;
      }
      if (++attributes > MAX_ATTRIBUTES)
        return "markup has a tag with too many attributes";

      // A name, which may start with "="
      i++;
      while (
        i < end &&
        !SPACE.test(html[i]) &&
        html[i] !== "/" &&
        html[i] !== ">" &&
        html[i] !== "="
      )
        i++;
      while (i < end && SPACE.test(html[i])) i++;
      if (html[i] !== "=") continue;

      // Its value: quoted, or up to a space or ">"
      i++;
      while (i < end && SPACE.test(html[i])) i++;
      if (html[i] === '"' || html[i] === "'") {
        const close = html.indexOf(html[i], i + 1);
        i = close === -1 ? end : close + 1;
      } else {
        while (i < end && !SPACE.test(html[i]) && html[i] !== ">") i++;
      }
    }
    at = i;
  }
}

// The deepest the parser may nest elements. Real pages are a few dozen deep.
// The parser and the serialiser recurse, so a document nested thousands deep
// overflows the stack, and parse5 slows down with the depth (100,000 levels
// took 40s), so the tree is cut off while it is built, not measured after.
const MAX_DEPTH = 500;

// The parser's tree adapter, with a limit on how deep a node can be put
let limited;

function treeAdapter() {
  if (limited) return limited;

  const { adapter } = require("parse5-htmlparser2-tree-adapter");
  const check = (parent) => {
    let node = parent;
    for (let depth = 0; node; depth++) {
      if (depth > MAX_DEPTH)
        throw new MarkupError("markup is nested too deeply");
      node = node.parent;
    }
  };

  limited = Object.assign({}, adapter, {
    appendChild(parent, child) {
      check(parent);
      adapter.appendChild(parent, child);
    },
    insertBefore(parent, child, reference) {
      check(parent);
      adapter.insertBefore(parent, child, reference);
    },
  });
  return limited;
}

// The document parse5 builds from the HTML, exactly as cheerio.load(html)
// would build it (same parser, same adapter, same options) but refused when it
// is too large, has too many tags or is nested too deeply
function parseDocument(html) {
  if (typeof html !== "string") throw new MarkupError("markup is not text");
  const reason = tooLarge(html);
  if (reason) throw new MarkupError(reason);
  return require("parse5").parse(html, {
    scriptingEnabled: true,
    treeAdapter: treeAdapter(),
  });
}

// cheerio, which is only loaded when something is parsed
function load(html) {
  return require("cheerio").load(parseDocument(html), {
    decodeEntities: false,
  });
}

// Runs an operation, turning what hostile markup does to the parser and the
// serialiser (a stack overflow in a document the depth limit missed) into a
// MarkupError
function guard(operation) {
  try {
    return operation();
  } catch (err) {
    if (err instanceof MarkupError) throw err;
    if (err instanceof RangeError)
      throw new MarkupError("markup is nested too deeply");
    throw err;
  }
}

function isHTTP(value) {
  if (typeof value !== "string" || !value || value.length > MAX_URL_LENGTH)
    return false;
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch (e) {
    return false;
  }
}

// ---- Named extractions (for the fetch job's kind "html") ----

// A video the page names in its Open Graph tags (bandcamp's player): its URL
// and size, each only if it is there. A value that is not an http(s) URL
// without quotes, spaces or angle brackets (which the caller puts in an
// attribute), or not a whole number of pixels, is left out.
function ogVideo($) {
  const content = (property) => {
    const value = $(`meta[property="${property}"]`).first().attr("content");
    return typeof value === "string" ? value.trim() : "";
  };
  const size = (property) => {
    const value = content(property);
    if (!/^\d{1,5}$/.test(value)) return undefined;
    const n = Number(value);
    return n > 0 && n <= MAX_DIMENSION ? n : undefined;
  };
  const src = content("og:video");
  const found = {};
  if (isHTTP(src) && !/["'<>\s]/.test(src)) found.src = src;
  if (size("og:video:width")) found.width = size("og:video:width");
  if (size("og:video:height")) found.height = size("og:video:height");
  return found;
}

// What a link card shows for a page (build/plugins/linkCards): its title,
// description, site name and the <title> as it stands (for Google Docs, whose
// pages have no Open Graph tags), each as capped text, and its preview image
// and largest icon, each an http(s) URL resolved against base, the page's URL
// after redirects. A field the page doesn't have is left out.
const CARD_TEXT_LENGTH = 300;

function linkCard($, base) {
  const meta = (selector) => {
    const value = $(selector).first().attr("content");
    return typeof value === "string" ? value : "";
  };
  const text = (value) => fieldText(value).slice(0, CARD_TEXT_LENGTH);
  const absolute = (value) => {
    if (typeof value !== "string" || !value.trim()) return "";
    try {
      const url = new URL(value.trim(), base);
      const href = url.toString();
      if (url.username || url.password || !isHTTP(href)) return "";
      return /["'<>\s]/.test(href) ? "" : href;
    } catch (e) {
      return "";
    }
  };

  const found = {
    title: text(
      meta('meta[property="og:title"]') ||
        meta('meta[name="twitter:title"]') ||
        $("title").first().text()
    ),
    documentTitle: text($("title").first().text()),
    description: text(
      meta('meta[property="og:description"]') ||
        meta('meta[name="description"]') ||
        meta('meta[name="twitter:description"]')
    ),
    siteName: text(meta('meta[property="og:site_name"]')),
    image: absolute(
      meta('meta[property="og:image"]') || meta('meta[name="twitter:image"]')
    ),
    icon: absolute(largestIcon($)),
  };

  for (const key of Object.keys(found)) if (!found[key]) delete found[key];
  return found;
}

// The href of the page's largest <link rel="...icon...">: by its sizes, then
// an apple-touch-icon (180px), then any other
function largestIcon($) {
  let best = null;
  $("link[rel]").each((i, el) => {
    if (i > MAX_URLS) return false;
    const rel = String($(el).attr("rel") || "").toLowerCase();
    const href = $(el).attr("href");
    if (!/icon/.test(rel) || typeof href !== "string" || !href) return;
    const sizes = String($(el).attr("sizes") || "").toLowerCase();
    let size = sizes === "any" ? MAX_DIMENSION : 0;
    for (const match of sizes.matchAll(/(\d{1,5})x(\d{1,5})/g))
      size = Math.max(size, Number(match[1]), Number(match[2]));
    if (!size) size = rel.includes("apple-touch") ? 180 : 16;
    if (!best || size > best.size) best = { href, size };
  });
  return best ? best.href : "";
}

const EXTRACTIONS = {
  "og-video": ogVideo,
  "link-card": linkCard,
};

// The data a named extraction finds in a page; throws a MarkupError. base is
// the page's URL, against which an extraction resolves relative URLs.
function extract(name, html, base) {
  if (!Object.prototype.hasOwnProperty.call(EXTRACTIONS, name)) {
    throw new MarkupError("unknown extraction");
  }
  return guard(() => EXTRACTIONS[name](load(html), base));
}

// ---- Named scans and rewrites (for the parse-html job) ----

// Which elements a post's assets are in, and which of their URLs the importer
// downloads. These are the importer's own rules: the same as when the
// importer parsed the post itself.
//
// An image is any <img src>; a PDF is an <a href> whose path ends in .pdf (the
// whole link, so ".pdf?x=1" is not one); audio is any <audio src>.
function pdfLink(href) {
  return extname(href) === ".pdf";
}

const KINDS = {
  images: { tag: "img", attribute: "src", wanted: isHTTP },
  pdfs: {
    tag: "a",
    attribute: "href",
    wanted: (href) => isHTTP(href) && pdfLink(href),
  },
  audio: { tag: "audio", attribute: "src", wanted: isHTTP },
};

function kindOf(kind) {
  if (!Object.prototype.hasOwnProperty.call(KINDS, kind))
    throw new MarkupError("unknown kind");
  return KINDS[kind];
}

// The URLs of one kind of asset, each once, in the order the post has them (at
// most MAX_URLS), and the post's HTML as the parser writes it back: with
// nothing to change, that is what the importer keeps.
function scan(kind, html) {
  const { tag, attribute, wanted } = kindOf(kind);
  return guard(() => {
    const $ = load(html);
    const urls = new Set();
    $(tag).each((i, el) => {
      const value = $(el).attr(attribute);
      if (urls.size < MAX_URLS && wanted(value)) urls.add(value);
    });
    return { urls: [...urls], html: $.html() };
  });
}

function checkReplacements(replacements) {
  if (!Array.isArray(replacements) || replacements.length > MAX_URLS) {
    throw new MarkupError("invalid replacements");
  }
  const map = new Map();
  for (const entry of replacements) {
    const valid =
      Array.isArray(entry) &&
      entry.length === 2 &&
      isHTTP(entry[0]) &&
      typeof entry[1] === "string" &&
      entry[1] &&
      entry[1].length <= MAX_NAME_LENGTH;
    if (!valid) throw new MarkupError("invalid replacements");
    map.set(entry[0], entry[1]);
  }
  return map;
}

// The post's HTML with each URL that has a replacement changed to it:
//   images: the <img>'s src, and the link around it if that went to the same URL
//   pdfs:   the <a>'s href, and its text if that was the URL
//   audio:  the <audio>'s src
function rewrite(kind, html, replacements) {
  const { tag, attribute } = kindOf(kind);
  const map = checkReplacements(replacements);
  return guard(() => {
    const $ = load(html);
    $(tag).each((i, el) => {
      const value = $(el).attr(attribute);
      if (typeof value !== "string" || !map.has(value)) return;
      const name = map.get(value);

      if (kind === "pdfs" && $(el).text() === value) $(el).text(name);
      $(el).attr(attribute, name);

      if (kind === "images") {
        const parent = $(el).parent();
        if (parent.attr("href") === value) parent.attr("href", name);
      }
    });
    return $.html();
  });
}

// ---- Relative links (for the parse-html job) ----

// The attributes that hold a post's links and media
const LINKS = [
  ["a", "href"],
  ["img", "src"],
  ["audio", "src"],
  ["video", "src"],
  ["source", "src"],
  ["iframe", "src"],
];

// The post's HTML with each relative link made absolute against base, the
// post's own address, so its images can be downloaded and its links still
// work once the post is somewhere else. Anchors (#note) stay as they are.
function resolve(html, base) {
  if (!isHTTP(base)) throw new MarkupError("invalid base");
  return guard(() => {
    const $ = load(html);
    for (const [tag, attribute] of LINKS)
      $(tag).each((i, el) => {
        const value = $(el).attr(attribute);
        if (typeof value !== "string" || !value.trim()) return;
        if (value.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(value)) return;
        try {
          $(el).attr(attribute, new URL(value, base).href);
        } catch (e) {
          // Not a URL: left as it is
        }
      });
    // srcset lists further copies of an image, which this doesn't rewrite
    $("img, source").removeAttr("srcset");
    return $("body").html() || "";
  });
}

// ---- Named documents (for the parse-html job) ----

// An export's own page for one post, read into plain fields and the post's
// body as HTML. Like the extractions, each is named here and the caller only
// picks one.

const MAX_FIELD_LENGTH = 1000;

// An element's text with its white space collapsed, capped
function fieldText(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_FIELD_LENGTH);
}

// A date the page gives in a datetime attribute, as ISO 8601, or ""
function isoDate(value) {
  if (typeof value !== "string" || value.length > 64) return "";
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : "";
}

// A post in a Medium export (posts/*.html): its title (h1.p-name), subtitle
// (the p-summary section), the time it was published (time.dt-published,
// which a draft lacks), its address on Medium (a.p-canonical) and its body
// (the e-content section) without the title and subtitle Medium repeats at
// the top of it
function mediumPost($) {
  const body = $('section[data-field="body"]').first();
  body.find(".section-divider").remove();
  body.find(".graf--title").first().remove();
  body.find(".graf--subtitle").first().remove();

  const canonical = $("a.p-canonical").first().attr("href");
  return {
    fields: {
      title: fieldText($("h1.p-name").first().text()),
      subtitle: fieldText($('section[data-field="subtitle"]').first().text()),
      published: isoDate($("time.dt-published").first().attr("datetime")),
      canonical: isHTTP(canonical) ? canonical : "",
    },
    // An empty draft is the section's wrappers and nothing in them
    html:
      body.length &&
      (body.text().trim() || body.find("img, iframe, video, audio").length)
        ? body.html() || ""
        : "",
  };
}

// Substack's widgets as a reader of the post would never want them in a
// file: subscribe forms and buttons, polls, and players for media the
// export doesn't include
const SUBSTACK_CHROME = [
  '[data-component-name="SubscribeWidgetToDOM"]',
  ".subscription-widget-wrap",
  ".subscription-widget-wrap-editor",
  '[data-component-name="PollToDOM"]',
  '[data-component-name="AudioPlaceholder"]',
  '[data-component-name="VideoPlaceholder"]',
  ".image-link-expand",
  "form",
  "button",
  "svg",
].join(", ");

const SUBSCRIBE_OR_SHARE = /\/subscribe\b|[?&]action=share\b|\/share\b/;

// The attributes Substack keeps its widgets' settings in, as JSON
function dataAttrs(el) {
  const value = el.attr("data-attrs");
  if (typeof value !== "string" || value.length > 64 * 1024) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (e) {
    return {};
  }
}

// A post's body in a Substack export (posts/<id>.html): the post without
// Substack's widgets, its buttons as plain links (or gone, for the ones that
// subscribe or share), a post it embedded as a link to it, and each image
// on its own rather than inside a link to a bigger copy of itself
function substackPost($) {
  $(SUBSTACK_CHROME).remove();

  $('[data-component-name="ButtonCreateButton"], .button-wrapper').each(
    (i, el) => {
      const link = $(el).find("a").first();
      const href = link.attr("href");
      if (!isHTTP(href) || SUBSCRIBE_OR_SHARE.test(href))
        return void $(el).remove();
      const replacement = $("<p><a></a></p>");
      replacement.find("a").attr("href", href).text(fieldText(link.text()));
      $(el).replaceWith(replacement);
    }
  );

  $(".embedded-post-wrap").each((i, el) => {
    const { url, title } = dataAttrs($(el));
    if (!isHTTP(url)) return void $(el).remove();
    const replacement = $("<p><a></a></p>");
    replacement
      .find("a")
      .attr("href", url)
      .text(fieldText(typeof title === "string" && title ? title : url));
    $(el).replaceWith(replacement);
  });

  $("a.image-link").each((i, el) => {
    const img = $(el).find("img").first();
    if (!img.length) return void $(el).remove();
    // Substack keeps the original upload (a HEIC or a 8064px photo from a
    // phone) as the image's source. Its srcset lists the copies its CDN
    // makes, up to the 1456px it shows; the widest is the one to keep, else
    // the CDN's full-size copy the image links to.
    const href = $(el).attr("href");
    const copy =
      widest(img.attr("srcset")) ||
      widest($(el).find("source").first().attr("srcset"));
    if (copy) img.attr("src", copy);
    else if (/\.(heic|heif)$/i.test(img.attr("src") || "") && isHTTP(href))
      img.attr("src", href);
    $(el).replaceWith(img);
  });

  $("picture").each((i, el) => {
    const img = $(el).find("img").first();
    if (img.length) $(el).replaceWith(img);
    else $(el).remove();
  });

  $("img").each((i, el) => {
    $(el).removeAttr("srcset").removeAttr("sizes").removeAttr("data-attrs");
  });

  return { fields: {}, html: $("body").html() || "" };
}

// The widest copy an image's srcset lists ("url 640w, url 1280w"), if any.
// A URL may hold commas (Substack's CDN: w_424,c_limit,f_auto), so the list
// is read as runs of non-spaces: a URL, then the width after it.
function widest(srcset) {
  if (typeof srcset !== "string" || srcset.length > 64 * 1024) return;
  // A comma straight after a width ("400w,https://...") still ends the
  // candidate, though a comma in a URL doesn't
  const tokens = srcset
    .replace(/(\s\d{1,5}w),(?=\S)/g, "$1, ")
    .trim()
    .split(/\s+/);
  let best;
  for (let i = 0; i + 1 < tokens.length; i++) {
    const width = /^(\d{1,5})w,?$/.exec(tokens[i + 1]);
    if (!width) continue;
    const url = tokens[i].replace(/^,+/, "");
    if (isHTTP(url) && (!best || Number(width[1]) > best.width))
      best = { url, width: Number(width[1]) };
    i++;
  }
  return best && best.url;
}

// A post from Tumblr's API, its images at the largest size Tumblr lists
// rather than the 640 pixels wide its src gives
function tumblrPost($) {
  $("img[srcset]").each((i, el) => {
    const url = widest($(el).attr("srcset"));
    if (url) $(el).attr("src", url);
    $(el).removeAttr("srcset").removeAttr("sizes");
  });
  return { fields: {}, html: $("body").html() || "" };
}

// A post page in a Tumblr export (posts/html/<id>.html): the body, then a
// footer (#footer) with the date it was posted (#timestamp, as "June 3rd,
// 2012 4:12pm") and its tags (.tag). The post's title is its first non-empty
// h1. Its images, and the posters of its videos, are files in the export's
// media folder, written as "../../media/<file>": they are listed (media, in
// order, and posters) for the importer to read from the archive and are left
// in the HTML for it to point at the copies it writes. A video or audio file
// of the export is dropped from the HTML, as it is not imported.
const MAX_MEDIA = 500;

function tumblrExportPost($) {
  const canonical = $('link[rel="canonical"]').first().attr("href");
  $("script, style, link, noscript").remove();

  const footer = $("#footer").first();
  const timestamp = fieldText($("#timestamp").first().text() || footer.text());
  const tags = [];
  $(".tag").each((i, el) => {
    const tag = fieldText($(el).text());
    if (tag && tags.length < 100 && !tags.includes(tag)) tags.push(tag);
  });
  footer.remove();

  const local = (src) =>
    typeof src === "string" &&
    src &&
    !isHTTP(src) &&
    /(^|\/)media\/[^/]+$/.test(src);

  const posters = [];
  $("video, audio").each((i, el) => {
    const poster = $(el).attr("poster");
    if (local(poster) && posters.length < MAX_MEDIA) posters.push(poster);
    const sources = $(el)
      .find("source")
      .toArray()
      .map((source) => $(source).attr("src"))
      .concat($(el).attr("src"));
    if (sources.some(local) || local(poster)) $(el).remove();
  });

  // Tumblr sends a link through t.umblr.com/redirect?z=<the real address>
  $("a[href]").each((i, el) => {
    const href = $(el).attr("href");
    if (!isHTTP(href)) return;
    const url = new URL(href);
    const target = url.searchParams.get("z");
    if (url.hostname === "t.umblr.com" && isHTTP(target))
      $(el).attr("href", target);
  });

  let title = "";
  $("h1").each((i, el) => {
    if (!$(el).text().trim()) return void $(el).remove();
    if (title) return;
    title = fieldText($(el).text());
    // A link post's heading is its link: keep the link in the body
    const link = $(el).find("a[href]").first();
    if (link.length && isHTTP(link.attr("href")))
      $(el).replaceWith($("<p></p>").append(link));
    else $(el).remove();
  });

  const media = [];
  $("img").each((i, el) => {
    const src = $(el).attr("src");
    if (local(src) && !media.includes(src) && media.length < MAX_MEDIA)
      media.push(src);
  });

  const body = $("body").first();
  return {
    fields: {
      title,
      timestamp,
      tags,
      media,
      posters,
      canonical: isHTTP(canonical) ? canonical : "",
      // The start of its text, to name an untitled post after
      excerpt: fieldText(body.text()).slice(0, 200),
    },
    html:
      body.text().trim() || body.find("img, iframe").length
        ? body.html() || ""
        : "",
  };
}

// A date LinkedIn's article files give as "Created on 2024-06-22 10:12", or ""
function linkedinDate(line, label) {
  const match = new RegExp(
    "^" + label + " on (\\d{4}-\\d{2}-\\d{2}(?: \\d{2}:\\d{2}(?::\\d{2})?)?)"
  ).exec(line);
  return match ? match[1] : "";
}

// An article in LinkedIn's data export (Articles/Articles/*.html): its title
// (the <title>, else the h1 at the top of the body), its address on LinkedIn
// (the link in that h1), the "Created on 2024-06-22 10:12" and "Published on
// ..." lines (p.created, p.published; a draft has no published line) and its
// body without any of them
function linkedinArticle($) {
  $("script, style").remove();
  const body = $("body").first();
  const heading = body.find("h1").first();

  const title =
    fieldText($("title").first().text()) || fieldText(heading.text());
  const href = heading.find("a").first().attr("href");
  const created = fieldText(body.find("p.created").first().text());
  const published = fieldText(body.find("p.published").first().text());

  heading.remove();
  body.find("p.created, p.published").remove();

  return {
    fields: {
      title,
      canonical: isHTTP(href) ? href : "",
      created: linkedinDate(created, "Created"),
      published: linkedinDate(published, "Published"),
    },
    html:
      body.text().trim() || body.find("img, iframe, video, audio").length
        ? body.html() || ""
        : "",
  };
}

const DOCUMENTS = {
  "linkedin-article": linkedinArticle,
  "medium-post": mediumPost,
  "substack-post": substackPost,
  "tumblr-post": tumblrPost,
  "tumblr-export-post": tumblrExportPost,
};

// The fields and body HTML a named document reader finds; throws a MarkupError
function read(name, html) {
  if (!Object.prototype.hasOwnProperty.call(DOCUMENTS, name)) {
    throw new MarkupError("unknown document");
  }
  return guard(() => DOCUMENTS[name](load(html)));
}

// ---- Markdown (for the parse-html job) ----

let turndown;

// Imported posts are Markdown that WordPress and others put in HTML, and
// HTML. Turndown parses the HTML.
function markdownService() {
  if (turndown) return turndown;

  const Turndown = require("turndown");
  const { gfm } = require("turndown-plugin-gfm");

  turndown = new Turndown({
    headingStyle: "atx", // "# Heading", not the default underline
    bulletListMarker: "-", // defaults to *
    codeBlockStyle: "fenced", // defaults to indented
    emDelimiter: "*", // defaults to _
  });
  turndown.use(gfm);

  // WordPress sometimes includes Markdown inside the HTML content of an item.
  // By default Turndown escapes it (_Hey_ becomes \_Hey\_) since it assumes the
  // input is pure HTML; the importer wants the Markdown, so nothing is escaped.
  turndown.escape = (text) => text;
  // A details block has no Markdown form: kept as HTML, its summary stays
  // its summary rather than running into the text after it
  turndown.keep(["audio", "video", "iframe", "details"]);
  return turndown;
}

function markdown(html) {
  // Turndown has a parser of its own; parsing the HTML here first, with the
  // limits, refuses what it would be slow or overflow on
  return guard(() => {
    parseDocument(html);
    return markdownService().turndown(html).trim();
  });
}

module.exports = {
  MarkupError,
  extract,
  read,
  resolve,
  scan,
  rewrite,
  markdown,
  EXTRACTIONS: Object.keys(EXTRACTIONS),
  DOCUMENTS: Object.keys(DOCUMENTS),
  KINDS: Object.keys(KINDS),
  MAX_HTML_BYTES,
  MAX_TAGS,
  MAX_URLS,
  MAX_URL_LENGTH,
};
