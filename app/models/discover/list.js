const cheerio = require("cheerio");
const client = require("../client");
const Blog = require("../blog");
const Entry = require("../entry");
const key = require("./key");
const post = require("./post");
const photos = require("./photos");
const profile = require("./profile");
const getUserById = require("../user/getById");
const { getSubscriptionDurationMs } = require("../user/subscriptionTenure");

const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 100;
const EXCERPT_LENGTH = 200;

// Enough text for the clipped block above the photos
const TEXT_LENGTH = 1500;

// The paragraphs of a post's text, for a card which shows it: plain text,
// without the title and without empty or image-only paragraphs
function paragraphs(entry) {
  if (!entry || !entry.body) return [];

  const $ = cheerio.load(entry.body);
  const title = (entry.title || "").trim();
  const result = [];
  let length = 0;

  $("p").each(function () {
    if (length >= TEXT_LENGTH) return false;
    const text = $(this).text().replace(/\s+/g, " ").trim();
    if (!text || text === title) return;
    result.push(text);
    length += text.length;
  });

  return result;
}

// The paragraphs above a card's photos: the text the maintainer wrote for it,
// or the post's own when the card shows it
function cardText(record, entry) {
  if (record.text) return record.text.split("\n\n");
  return record.showText ? paragraphs(entry) : [];
}

function excerpt(text) {
  text = (text || "").replace(/\s+/g, " ").trim();
  if (text.length <= EXCERPT_LENGTH) return text;
  return text.slice(0, EXCERPT_LENGTH).replace(/\s+\S*$/, "") + "…";
}

// Why a post isn't shown, or null when it is. Every check is made against
// the live blog and entry, so a stored post never changes when its site
// turns the setting off or its author edits it.
function hiddenBecause(record, blog, entry, shown) {
  if (!blog) return "The site no longer exists";
  if (blog.isDisabled) return "The site is disabled";
  if (blog.includeInDiscover === false)
    return "The site has turned off Discover";
  if (blog.accessVersion) return "The site is password protected";
  if (!entry || entry.deleted) return "The post was deleted";
  if (entry.draft || entry.scheduled || !entry.url)
    return "The post is not published";
  if (record.photos.length && !shown.length)
    return "The chosen photos are no longer in the post";
  return null;
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// Within the last week: "today", "yesterday" or "3 days ago", by calendar day
// in the blog's time zone. Older: "19 Nov 2026". The page isn't cached, so
// this is worked out as it is rendered.
function formatDate(dateStamp, timeZone, now = Date.now()) {
  if (!dateStamp) return "";

  const parts = (stamp, zone) => {
    const found = {};
    for (const { type, value } of new Intl.DateTimeFormat("en-US", {
      day: "numeric",
      month: "short",
      year: "numeric",
      timeZone: zone,
    }).formatToParts(new Date(stamp)))
      found[type] = value;
    return found;
  };

  let zone = timeZone || "UTC";

  try {
    parts(now, zone);
  } catch (err) {
    zone = "UTC";
  }

  const then = parts(dateStamp, zone);

  // Within the last week, how long ago by the clock: "5 minutes ago",
  // "3 hours ago", "1 day ago", "6 days ago"
  const ago = now - dateStamp;
  const count = (n, unit) => `${n} ${unit}${n === 1 ? "" : "s"} ago`;

  if (ago >= 0 && ago < HOUR)
    return count(Math.max(1, Math.floor(ago / MINUTE)), "minute");
  if (ago >= 0 && ago < DAY) return count(Math.floor(ago / HOUR), "hour");
  if (ago >= 0 && ago < 7 * DAY) return count(Math.floor(ago / DAY), "day");

  return `${then.day} ${then.month} ${then.year}`;
}

function site(record, blog, extended) {
  if (!extended) return { label: record.blogID, url: "", name: record.blogID };

  const name = blog.title || extended.pretty.label;

  return {
    label: extended.pretty.label,
    url: extended.url,
    host: new URL(extended.url).host,
    // "example.com", for the box of a post without photos
    address: new URL(extended.url).host.replace(/^www\./, ""),
    name,
    avatar: blog.avatar || "",
    initial: name.trim().charAt(0).toUpperCase(),
  };
}

// The card for a screenshot of a site's home page, or of the page at its
// path, dated when the maintainer added it. The screenshot links to that page. The maintainer's own text, if set, is shown
// above it.
function screenshotCard(record, blog) {
  const extended = blog ? Blog.extend(blog) : null;
  let hidden = null;

  if (!blog) hidden = "The site no longer exists";
  else if (blog.isDisabled) hidden = "The site is disabled";
  else if (blog.includeInDiscover === false)
    hidden = "The site has turned off Discover";
  else if (blog.accessVersion) hidden = "The site is password protected";
  else if (!record.photos.length) hidden = "The screenshot is missing";

  const item = {
    id: record.id,
    type: record.type,
    screenshot: true,
    blogID: record.blogID,
    entryID: "",
    added: record.added,
    hidden,
    site: site(record, blog, extended),
    date: formatDate(record.added, blog && blog.timeZone),
    datetime: record.added ? new Date(record.added).toISOString() : "",
    photos: record.photos.map((photo, index) => ({
      src: photos.url(record.blogID, photo.path),
      srcset: photos.srcset(record.blogID, photo),
      width: photo.width,
      height: photo.height,
      first: index === 0,
    })),
    excerpt: "",
    showText: false,
    ownText: !!record.text,
    text: record.text ? record.text.split("\n\n") : [],
  };

  item.title = item.site.name;
  item.url =
    record.path && item.site.url
      ? new URL(record.path, item.site.url).href
      : item.site.url;

  return item;
}

// The card for a post, with the live title and URL. A photo merged in from
// another post (post.js, merge) is shown while it is still in that post,
// found in merged by its entryID, and links to it.
function card(record, blog, entry, merged = new Map()) {
  if (record.type === "screenshot") return screenshotCard(record, blog);

  const from = (photo) => (photo.entryID ? merged.get(photo.entryID) : entry);
  const published = (other) =>
    other && !other.deleted && !other.draft && !other.scheduled && other.url;
  const shown = entry
    ? record.photos.filter(
        (photo) =>
          (!photo.entryID || published(from(photo))) &&
          photos.stillInEntry(record.blogID, from(photo), photo.source)
      )
    : [];

  const hidden = hiddenBecause(record, blog, entry, shown);
  const extended = blog ? Blog.extend(blog) : null;
  const link = (other) =>
    extended && other && other.url ? extended.url + other.url : "";

  return {
    id: record.id,
    blogID: record.blogID,
    entryID: record.entryID,
    added: record.added,
    hidden,
    title: record.title || (entry && entry.title) || record.entryID,
    url: extended && entry && entry.url ? extended.url + entry.url : "",
    site: site(record, blog, extended),
    date: entry ? formatDate(entry.dateStamp, blog && blog.timeZone) : "",
    datetime:
      entry && entry.dateStamp ? new Date(entry.dateStamp).toISOString() : "",
    photos: shown.map((photo, index) => ({
      src: photos.url(record.blogID, photo.path),
      srcset: photos.srcset(record.blogID, photo),
      width: photo.width,
      height: photo.height,
      first: index === 0,
      // A merged photo's own post; the others use the card's URL
      ...(photo.entryID ? { url: link(from(photo)) } : {}),
    })),
    stacked: record.stacked,
    excerpt: shown.length
      ? ""
      : (record.text || "").replace(/\n\n/g, " ") ||
        excerpt(entry && entry.summary),
    showText: record.showText,
    // The card's own text stands alone, without the post's title above it
    ownText: !!record.text,
    // The maintainer left the post's title off the card. The title link
    // stays for screen readers, since the photos' links are hidden from them.
    hideTitle: !!record.hideTitle,
    titleClass: record.hideTitle ? " discover-title-hidden" : "",
    text: shown.length ? cardText(record, entry) : [],
  };
}

// Resolves to the cards for the records, loading each blog once
// A profile set by the maintainer (./profile) replaces the site's own name,
// avatar and bio. site.custom says which, so that sites.txt details don't
// replace them in turn (documentation/discover.js).
function applyProfile(site, saved) {
  site.custom = { name: false, avatar: false, bio: false };
  if (!saved) return site;

  if (saved.name) {
    site.name = saved.name;
    site.initial = saved.name.charAt(0).toUpperCase();
    site.custom.name = true;
  }

  if (saved.avatar) {
    site.avatar = saved.avatar;
    site.custom.avatar = true;
  }

  if (saved.bio) {
    site.bio = saved.bio;
    site.custom.bio = true;
  }

  return site;
}

// How long the blog's owner has been subscribed (ms), for the popover's
// "Joined Blot 7 years ago" (documentation/discover.js), or null
async function tenure(blog) {
  if (!blog || !blog.owner) return null;
  const user = await getUserById(blog.owner);
  return user ? getSubscriptionDurationMs(user) : null;
}

async function cards(records) {
  const blogs = new Map();
  const tenures = new Map();
  const result = [];
  const profiles = await profile.getMany(
    records.map((record) => record.blogID)
  );

  for (const record of records) {
    if (!blogs.has(record.blogID))
      blogs.set(record.blogID, await Blog.get({ id: record.blogID }));

    const blog = blogs.get(record.blogID);
    const entry =
      blog && record.entryID
        ? await Entry.get(record.blogID, record.entryID)
        : null;

    // The posts whose photos were merged into this one's card
    const merged = new Map();
    for (const photo of entry ? record.photos : [])
      if (photo.entryID && !merged.has(photo.entryID))
        merged.set(
          photo.entryID,
          await Entry.get(record.blogID, photo.entryID)
        );

    if (!tenures.has(record.blogID))
      tenures.set(record.blogID, await tenure(blog));

    const item = card(record, blog, entry, merged);
    item.site.tenure = tenures.get(record.blogID);
    applyProfile(item.site, profiles.get(record.blogID));
    result.push(item);
  }

  return result;
}

// Newest first. Resolves to { posts, next }: next is the cursor for the
// following page (pass it back as before), or null at the end. Hidden posts
// are skipped, and pages are filled from further down the list, unless all
// is set (the manage page), which returns them with the reason they're
// hidden.
async function list(options = {}) {
  const limit = Math.min(
    Math.max(parseInt(options.limit, 10) || DEFAULT_LIMIT, 1),
    MAX_LIMIT
  );
  const all = options.all === true;
  const before = parseInt(options.before, 10);

  let max = Number.isFinite(before) && before > 0 ? "(" + before : "+inf";
  const posts = [];
  let next = null;

  while (posts.length < limit) {
    const want = limit - posts.length;

    const batch = await client.zRangeWithScores(key.posts(), max, "-inf", {
      BY: "SCORE",
      REV: true,
      LIMIT: { offset: 0, count: want },
    });

    if (!batch.length) {
      next = null;
      break;
    }

    const records = await post.getMany(batch.map((item) => item.value));

    for (const item of await cards(records)) {
      if (all || !item.hidden) posts.push(item);
    }

    const last = batch[batch.length - 1].score;
    max = "(" + last;
    next = last;

    if (batch.length < want) {
      next = null;
      break;
    }
  }

  return { posts, next };
}

// The posts most recently put on Discover, whatever their own dates, for its
// RSS feed: the page is in the order posts were published, so an old post
// added today is far down it. Hidden posts are skipped.
async function recent(limit) {
  const ids = await client.zRange(key.posts(), 0, -1);
  const records = (await post.getMany(ids)).sort((a, b) => b.added - a.added);
  const posts = [];

  for (let i = 0; i < records.length && posts.length < limit; i += limit)
    for (const item of await cards(records.slice(i, i + limit)))
      if (!item.hidden && posts.length < limit) posts.push(item);

  return posts;
}

module.exports = list;
module.exports.recent = recent;
module.exports.cards = cards;
module.exports.formatDate = formatDate;
