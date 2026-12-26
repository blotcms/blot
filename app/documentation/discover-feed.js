// blot.im/discover/feed.rss: the posts most recently put on Discover, as RSS.
//
// Items are in the order they were added, and dated then, not when each post
// was published: a feed reader files items by date, so an old post added
// today would otherwise never surface. An item's guid is its ID on Discover,
// which stays the same if its site or its post's address changes.
const escape = require("escape-html");
const { LRUCache } = require("lru-cache");
const config = require("../config");
const Discover = require("../models/discover");
const { decorate } = require("./discover");

const LIMIT = 30;
const TITLE = "Discover - Blot";
const DESCRIPTION = "Recent posts from sites made with Blot.";

// Rendered once a minute at most, like the page (./discover.js): the proxy
// doesn't cache it either (proxy/config/blot-site.conf)
const TTL = 60 * 1000;
const rendered = new LRUCache({ max: 1, ttl: TTL });

// Characters XML 1.0 can't hold, even escaped: one would make the whole feed
// unreadable
// eslint-disable-next-line no-control-regex -- matching them is the point
const NOT_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;

const rfc822 = (ms) => new Date(ms).toUTCString();

// What the card shows (views/partials/discover-card.html), as plain HTML
function body(post) {
  const paragraphs = post.text.length
    ? post.text
    : [post.excerpt].filter(Boolean);
  const alt = post.screenshot ? `The home page of ${post.site.address}` : "";
  const html = paragraphs.map((text) => `<p>${escape(text)}</p>`);

  for (const photo of post.photos)
    html.push(
      `<p><a href="${escape(photo.url || post.url)}"><img src="${escape(photo.src)}" width="${Number(photo.width)}" height="${Number(photo.height)}" alt="${escape(alt)}"></a></p>`
    );

  html.push(
    `<p>From <a href="${escape(post.site.url)}">${escape(post.site.name)}</a></p>`
  );

  return html.join("\n");
}

function item(post) {
  return `  <item>
    <title>${escape(post.title)}</title>
    <link>${escape(post.url)}</link>
    <guid isPermaLink="false">${escape(post.id)}</guid>
    <pubDate>${rfc822(post.added)}</pubDate>
    <dc:creator>${escape(post.site.name)}</dc:creator>
    <description>${escape(body(post))}</description>
  </item>
`;
}

function feed(posts) {
  const origin = config.protocol + config.host;
  // Not the time now, which would change the ETag with every rendering
  const built = posts.length
    ? `  <lastBuildDate>${rfc822(posts[0].added)}</lastBuildDate>\n`
    : "";

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel>
  <title>${escape(TITLE)}</title>
  <link>${escape(origin)}/discover</link>
  <atom:link href="${escape(origin)}/discover/feed.rss" rel="self" type="application/rss+xml"/>
  <description>${escape(DESCRIPTION)}</description>
  <language>en</language>
${built}${posts.map(item).join("")}</channel>
</rss>
`.replace(NOT_XML, "");
}

module.exports = async function (req, res, next) {
  try {
    let xml = rendered.get("feed");

    if (xml === undefined) {
      const { sites } = res.locals.featured || { sites: [] };
      // decorate gives each featured site the name the page shows
      xml = feed(decorate(await Discover.recent(LIMIT), sites));
      rendered.set("feed", xml);
    }

    res.set("Content-Type", "application/rss+xml; charset=utf-8");
    res.set("Cache-Control", "public, max-age=" + TTL / 1000);
    // res.send adds an ETag and answers a matching If-None-Match with a 304
    res.send(xml);
  } catch (err) {
    next(err);
  }
};

module.exports.feed = feed;
