const { parseStringPromise } = require("xml2js");

// Reads a feed (RSS 2.0, Atom or JSON Feed) into the entries the importer
// writes. A feed usually holds only a site's latest posts, but some
// (Micro.blog's export, a WordPress feed with every post) hold them all.

function time(value) {
  if (!value) return undefined;
  const ms = new Date(String(value).trim()).valueOf();
  return Number.isFinite(ms) ? ms : undefined;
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
// the imported post keeps it
function permalink(link, site) {
  if (!link) return undefined;
  try {
    const url = new URL(link, site || undefined);
    if (site && new URL(site).hostname !== url.hostname) return undefined;
    return url.pathname === "/" ? undefined : url.pathname;
  } catch (e) {
    return undefined;
  }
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
  const slug = path
    ? path
        .split("/")
        .filter(Boolean)
        .pop()
        .replace(/\.[a-z]+$/i, "")
    : undefined;
  let absolute;
  try {
    absolute = link ? new URL(link, site || undefined).href : undefined;
  } catch (e) {
    absolute = undefined;
  }
  return {
    slug,
    link: http(absolute),
    title: String(title || "")
      .replace(/\s+/g, " ")
      .trim(),
    html,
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
    tags: [...new Set(tags.map((tag) => String(tag).trim()).filter(Boolean))],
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
        link: text(item.link) || text(item.guid),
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
  return new Error(
    "This isn't an RSS, Atom or JSON feed. Check the address, or upload the feed file."
  );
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
    let xml;
    try {
      xml = await parseStringPromise(trimmed, {
        strict: false,
        normalizeTags: false,
        charkey: "_",
      });
    } catch (e) {
      throw notAFeed();
    }
    // strict: false upper-cases names unless told otherwise; read both
    const lower = (object) => {
      if (Array.isArray(object)) return object.map(lower);
      if (!object || typeof object !== "object") return object;
      const result = {};
      for (const key of Object.keys(object))
        result[key === "$" || key === "_" ? key : key.toLowerCase()] =
          key === "$"
            ? Object.fromEntries(
                Object.entries(object.$).map(([name, value]) => [
                  name.toLowerCase(),
                  value,
                ])
              )
            : lower(object[key]);
      return result;
    };
    xml = lower(xml);
    if (!xml || typeof xml !== "object") throw notAFeed();
    if (xml.rss && xml.rss.channel) feed = rss(list(xml.rss.channel)[0]);
    else if (xml["rdf:rdf"])
      feed = rss(
        Object.assign({}, list(xml["rdf:rdf"].channel)[0], {
          item: xml["rdf:rdf"].item,
        })
      );
    else if (xml.feed) feed = atom(xml.feed);
    else throw notAFeed();
  }

  feed.entries = feed.entries.filter(
    (entry) => entry.html && entry.html.trim()
  );
  return feed;
}

module.exports = parse;
module.exports.permalink = permalink;
