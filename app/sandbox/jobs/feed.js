// Reads a feed (RSS 2.0, Atom or JSON Feed) from a remote site or an upload
// into the entries the importer writes, in the jail (the parse-html job's
// "feed" operation), so Node never parses it. A feed usually holds only a
// site's latest posts, but some (Micro.blog's export, a WordPress feed with
// every post) hold them all.
//
// What comes out is plain data: strings, numbers and lists, capped. A source
// that isn't a feed, or is too big to parse within the jail's memory, is a
// FeedError, which the job answers as meta.error.

class FeedError extends Error {}

// The parser holds a few hundred bytes per element, so the element count is
// what decides its memory: 8 MiB of empty elements takes about 325 MB
const MAX_ELEMENTS = 200 * 1000;
const MAX_ENTRIES = 20 * 1000;
const MAX_TITLE = 1000;
const MAX_TAGS = 100;
const MAX_TAG = 200;

// RFC 822 dates may end in a zone V8 doesn't know (CEST, BST): read as UTC
// rather than lose the date
function time(value) {
  if (!value) return undefined;
  const text = String(value).trim();
  let ms = new Date(text).valueOf();
  if (!Number.isFinite(ms))
    ms = new Date(text.replace(/\s+[A-Z]{2,5}$/, " GMT")).valueOf();
  return Number.isFinite(ms) ? ms : undefined;
}

// A title written as escaped HTML (Atom's type="html", WordPress's &#038;)
const ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};
function decode(text) {
  return String(text).replace(
    /&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,6});/gi,
    (match, code) => {
      if (code[0] === "#") {
        const point =
          code[1] === "x" || code[1] === "X"
            ? parseInt(code.slice(2), 16)
            : parseInt(code.slice(1), 10);
        return point > 0 && point <= 0x10ffff
          ? String.fromCodePoint(point)
          : match;
      }
      return ENTITIES[code.toLowerCase()] || match;
    }
  );
}

// One line of text, for a title or a tag
function line(value, max) {
  return decode(String(value || "").replace(/<[^>]*>/g, ""))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

// xml2js gives every element as an array of strings or { _, $ } objects
function text(node) {
  if (node === undefined || node === null) return "";
  if (Array.isArray(node)) return text(node[0]);
  if (typeof node === "string") return node;
  if (typeof node === "object" && typeof node._ === "string") return node._;
  return "";
}

function list(node) {
  if (node === undefined || node === null) return [];
  return Array.isArray(node) ? node : [node];
}

function escapeHTML(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function plainToHTML(value) {
  return String(value)
    .trim()
    .split(/\n{2,}/)
    .filter(Boolean)
    .map((paragraph) => "<p>" + escapeHTML(paragraph) + "</p>")
    .join("\n");
}

// The path of a post's address, when the post is on the feed's own site, so
// the imported post keeps it. It is decoded ("/café", not "/caf%C3%A9"), so
// the post's file is named with the characters themselves and importing the
// post again doesn't encode it a second time. A slash within a part of the
// path stays encoded, as do control characters (a newline would end the
// post's Link: line), and a part that isn't valid encoding stays as it is.
function permalink(link, site) {
  if (!link) return undefined;
  try {
    const url = new URL(link, site || undefined);
    if (site && new URL(site).hostname !== url.hostname) return undefined;
    return url.pathname === "/" ? undefined : decodePath(url.pathname);
  } catch (e) {
    return undefined;
  }
}

function decodePath(pathname) {
  return pathname
    .split("/")
    .map((part) => {
      try {
        return decodeURIComponent(part).replace(
          // eslint-disable-next-line no-control-regex -- control characters are what this keeps encoded
          /[/?#\\\x00-\x1f\x7f]/g,
          encodeURIComponent
        );
      } catch (e) {
        return part;
      }
    })
    .join("/");
}

function http(value) {
  return typeof value === "string" && /^https?:\/\//i.test(value.trim())
    ? value.trim()
    : undefined;
}

function build({
  title,
  html,
  link,
  site,
  date,
  updated,
  tags,
  summary,
  image,
}) {
  const metadata = {};
  if (http(image)) metadata.thumbnail = http(image);
  const path = permalink(link, site);
  // An untitled post (a Micro.blog note) is named after its address
  const last = path ? path.split("/").filter(Boolean).pop() : undefined;
  const slug = last ? last.replace(/\.[a-z]+$/i, "") || undefined : undefined;
  let absolute;
  try {
    absolute = link ? new URL(link, site || undefined).href : undefined;
  } catch (e) {
    absolute = undefined;
  }
  return {
    slug,
    link: http(absolute),
    title: line(title, MAX_TITLE),
    html: typeof html === "string" ? html : "",
    page: false,
    draft: false,
    permalink: path,
    summary: summary
      ? String(summary)
          .replace(/<[^>]*>/g, "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 500)
      : "",
    tags: [
      ...new Set(tags.map((tag) => line(tag, MAX_TAG)).filter(Boolean)),
    ].slice(0, MAX_TAGS),
    dateStamp: date,
    created: date,
    updated: updated || date,
    metadata,
  };
}

// https://www.jsonfeed.org/version/1.1/
function jsonFeed(feed) {
  const site = http(feed.home_page_url) || http(feed.feed_url);
  return {
    title: feed.title || "",
    site,
    entries: list(feed.items)
      .filter((item) => item && typeof item === "object")
      .map((item) => {
        const html =
          typeof item.content_html === "string"
            ? item.content_html
            : typeof item.content_text === "string"
              ? plainToHTML(item.content_text)
              : "";
        return build({
          title: item.title,
          html,
          link: item.url || item.external_url,
          site,
          date: time(item.date_published) || time(item.date_modified),
          updated: time(item.date_modified),
          tags: list(item.tags).filter((tag) => typeof tag === "string"),
          summary: item.summary,
          image: item.image || item.banner_image,
        });
      }),
  };
}

// An item's guid, when it says it is the post's address (isPermaLink isn't
// "false") and is one
function permalinkGUID(node) {
  const element = list(node)[0];
  const attributes = (element && element.$) || {};
  if (String(attributes.ispermalink).toLowerCase() === "false") return "";
  return http(text(element)) || "";
}

function rss(channel) {
  const site = http(text(channel.link));
  return {
    title: text(channel.title),
    site,
    entries: list(channel.item).map((item) => {
      const encoded = text(item["content:encoded"]);
      const description = text(item.description);
      const enclosure = list(item.enclosure)
        .map((node) => node && node.$)
        .find((attributes) => attributes && /^image\//.test(attributes.type));
      const thumbnail = list(item["media:thumbnail"])
        .concat(list(item["media:content"]))
        .map((node) => node && node.$ && node.$.url)
        .find(Boolean);
      return build({
        title: text(item.title),
        html: encoded || description,
        link: text(item.link) || permalinkGUID(item.guid),
        site,
        date:
          time(text(item.pubdate)) ||
          time(text(item["dc:date"])) ||
          time(text(item.pubDate)),
        tags: list(item.category).map(text),
        summary: encoded ? description : "",
        image: (enclosure && enclosure.url) || thumbnail,
      });
    }),
  };
}

// Atom content is text or escaped HTML. Inline XHTML, which feeds rarely use,
// is not read: the entry falls back to its summary.
function atomContent(node) {
  const element = list(node)[0];
  if (element === undefined) return "";
  if (typeof element === "string") return plainToHTML(element);
  const type = (element.$ && element.$.type) || "text";
  const value = typeof element._ === "string" ? element._ : "";
  if (type === "html" || type === "xhtml") return value;
  return plainToHTML(value);
}

function atom(feed) {
  const alternate = (links) => {
    const found = list(links)
      .map((link) => link && link.$)
      .filter(Boolean);
    const best =
      found.find((link) => !link.rel || link.rel === "alternate") || found[0];
    return best && best.href;
  };
  const site = http(alternate(feed.link));
  return {
    title: text(feed.title),
    site,
    entries: list(feed.entry).map((entry) => {
      const content = atomContent(entry.content);
      return build({
        title: text(entry.title),
        html: content || atomContent(entry.summary),
        link: alternate(entry.link),
        site,
        date: time(text(entry.published)) || time(text(entry.updated)),
        updated: time(text(entry.updated)),
        tags: list(entry.category)
          .map((category) => category && category.$ && category.$.term)
          .filter(Boolean),
        summary: content ? text(entry.summary) : "",
        image: list(entry["media:thumbnail"])
          .map((node) => node && node.$ && node.$.url)
          .find(Boolean),
      });
    }),
  };
}

function notAFeed() {
  return new FeedError(
    "This isn't an RSS, Atom or JSON feed. Check the address, or upload the feed file."
  );
}

// xml2js's non-strict mode upper-cases names; this reads them lower-cased.
// Its objects have no prototype, so a feed's element called __proto__ is
// only ever a key.
function lower(object) {
  if (Array.isArray(object)) return object.map(lower);
  if (!object || typeof object !== "object") return object;
  const result = Object.create(null);
  for (const key of Object.keys(object)) {
    if (key === "$") {
      result.$ = Object.create(null);
      for (const [name, value] of Object.entries(object.$))
        result.$[name.toLowerCase()] = value;
    } else {
      result[key === "_" ? key : key.toLowerCase()] = lower(object[key]);
    }
  }
  return result;
}

async function parseXML(source) {
  let elements = 0;
  for (
    let at = source.indexOf("<");
    at !== -1;
    at = source.indexOf("<", at + 1)
  )
    if (++elements > MAX_ELEMENTS)
      throw new FeedError("This feed is too large to import.");

  const { parseStringPromise } = require("xml2js");
  try {
    return lower(
      await parseStringPromise(source, {
        strict: false,
        normalizeTags: false,
        charkey: "_",
      })
    );
  } catch (e) {
    if (e instanceof RangeError)
      throw new FeedError("This feed is nested too deeply to import.");
    throw notAFeed();
  }
}

async function parse(source) {
  const trimmed = String(source || "")
    .replace(/^\uFEFF/, "")
    .trim();
  let feed;

  if (trimmed.startsWith("{")) {
    let json;
    try {
      json = JSON.parse(trimmed);
    } catch (e) {
      throw notAFeed();
    }
    if (!json || !Array.isArray(json.items)) throw notAFeed();
    feed = jsonFeed(json);
  } else {
    const xml = await parseXML(trimmed);
    if (!xml || typeof xml !== "object") throw notAFeed();
    if (xml.rss && xml.rss.channel) feed = rss(list(xml.rss.channel)[0] || {});
    else if (xml["rdf:rdf"])
      feed = rss(
        Object.assign({}, list(xml["rdf:rdf"].channel)[0], {
          item: xml["rdf:rdf"].item,
        })
      );
    else if (xml.feed) feed = atom(xml.feed);
    else throw notAFeed();
  }

  return {
    title: line(feed.title, MAX_TITLE),
    site: feed.site,
    entries: feed.entries
      .filter((entry) => entry.html && entry.html.trim())
      .slice(0, MAX_ENTRIES),
  };
}

module.exports = { parse, permalink, FeedError, MAX_ELEMENTS };
