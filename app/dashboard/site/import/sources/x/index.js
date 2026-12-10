const { posix } = require("path");
const fs = require("fs-extra");
const plainText = require("dashboard/site/import/helper/plain_text");
const importEntries = require("dashboard/site/import/helper/import_entries");
const archiveImages = require("dashboard/site/import/helper/archive_images");
const lifecycle = require("dashboard/site/import/lifecycle");

// An X (Twitter) archive (Settings → Your account → Download an archive of
// your data) is a zip with data/tweets.js, or data/tweets-part1.js and so on
// for a big account, and data/account.js, beside a data/tweets_media folder
// of the photos, videos and GIFs. A tweets file is JavaScript, not JSON:
// `window.YTD.tweets.part0 = [ { "tweet": { ... } }, ... ]` (some archives
// say `window.YTD.tweet.part0`, and copies kept by tools such as tweetback
// start `module.exports = [`). Some archives keep everything under one
// folder, so the files are found by name, wherever they are.
//
// The archive can be several GB because of its videos, so it is uploaded in
// pieces (large) and read in place: the tweets files and account.js are read
// whole, and only the photos of the tweets that are imported, a few at a
// time (helper/archive_images.js).
//
// Each tweet of the person's own becomes one short post, with no title. These
// are left out, because they are not the person's writing:
//   - retweets
//   - replies to other accounts. A reply is kept when it is to the archive's
//     owner (the account id in data/account.js, if the zip has it) or to
//     another tweet in the archive (the archive holds only the owner's own
//     tweets, so that is a self-reply, a thread).
//   - every version of an edited tweet but the latest (the archive has each
//     version as a tweet of its own)
//
// A photo is the archive's own file, data/tweets_media/<tweet id>-<the end of
// the photo's media_url_https>, re-encoded in the sandbox
// (helper/local_images.js). Only when the archive has no file for it (or it
// is over MAX_IMAGE_BYTES) is the photo's address on X linked, for the import
// to download. A video or GIF is linked, never downloaded or read.

const TWEETS = /(^|\/)data\/tweets?(-part(\d+))?\.js$/i;
const ACCOUNT = /(^|\/)data\/account\.js$/i;
const MEDIA = /(^|\/)tweets?_media\/([^/]+\.(jpe?g|png|gif|webp))$/i;

const NO_TWEETS =
  "No tweets found. Upload the zip file X sent you, without unzipping it.";

// A tweets file is read whole
const MAX_SCRIPT_BYTES = 64 * 1024 * 1024;

// A photo bigger than this is linked, not read from the archive
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;

// The value of a `window.YTD.name.part0 = [...]` file
function parseScript(text) {
  const start = text.indexOf("=");
  if (start === -1) throw new Error(NO_TWEETS);
  let value;
  try {
    value = JSON.parse(
      text
        .slice(start + 1)
        .trim()
        .replace(/;\s*$/, "")
    );
  } catch (e) {
    throw new Error(
      "This zip has a tweets file that isn't an X tweets file. Upload the zip file X sent you.",
      { cause: e }
    );
  }
  if (!Array.isArray(value)) throw new Error(NO_TWEETS);
  return value;
}

// The tweets in a tweets file, with or without the { tweet } wrapper of
// newer archives
function tweetsIn(text) {
  return parseScript(text)
    .map((item) => (item && item.tweet ? item.tweet : item))
    .filter((tweet) => tweet && typeof tweet === "object" && tweet.id_str);
}

// The account's id. data/account.js is JavaScript that may not be JSON (a
// copy of it may have been reformatted), so the id is looked for, not parsed.
function accountID(text) {
  const match = /["']?accountId["']?\s*:\s*["']?(\d+)/.exec(text);
  return match ? match[1] : null;
}

function isRetweet(tweet) {
  return !!tweet.retweeted_status || /^RT @/.test(tweet.full_text || "");
}

function escape(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// X's text has &amp; &lt; &gt; already escaped
function unescape(text) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function media(tweet) {
  const extended = tweet.extended_entities && tweet.extended_entities.media;
  if (Array.isArray(extended) && extended.length) return extended;
  return (tweet.entities && tweet.entities.media) || [];
}

// The best mp4 of a video or GIF
function videoURL(item) {
  const variants = ((item.video_info && item.video_info.variants) || [])
    .filter((variant) => variant.url && /mp4/.test(variant.content_type || ""))
    .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));
  return variants.length ? variants[0].url : null;
}

function isHTTP(url) {
  return typeof url === "string" && /^https?:\/\//i.test(url);
}

// The name of a photo's file in data/tweets_media
function mediaFile(tweet, item) {
  if (!isHTTP(item.media_url_https)) return null;
  const base = posix.basename(item.media_url_https.split(/[?#]/)[0]);
  return base ? tweet.id_str + "-" + base : null;
}

// The tweet's text and media as HTML. find(file), if given, returns the
// archive's copy of a photo as a ref (see helper/archive_images.js), or null,
// and refs is filled with the refs of the photos it found: those are not in
// the HTML, which keeps the address of only the photos the archive lacks.
function toHTML(tweet, find, refs = []) {
  let text = unescape(tweet.full_text || "");
  const links = [];

  // Each t.co link is swapped for a marker, then for the address it points to
  for (const url of (tweet.entities && tweet.entities.urls) || []) {
    if (!url.url || !isHTTP(url.expanded_url)) continue;
    text = text.split(url.url).join(`\uE000${links.length}\uE000`);
    links.push(url.expanded_url);
  }

  // The link at the end of a tweet with a picture or video is to that media
  for (const item of media(tweet))
    if (item.url) text = text.split(item.url).join("");

  const html = plainText(text.trim())
    .replace(/\uE000(\d+)\uE000/g, (_, index) => {
      const href = escape(links[Number(index)]);
      return `<a href="${href}">${href}</a>`;
    })
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim().replace(/\n/g, "<br>\n"))
    .filter(Boolean)
    .map((paragraph) => `<p>${paragraph}</p>`);

  for (const item of media(tweet)) {
    if (item.type === "photo" && isHTTP(item.media_url_https)) {
      const file = mediaFile(tweet, item);
      const ref = find && file && find(file);
      if (ref) {
        refs.push({
          ...ref,
          base: file,
          alt: item.ext_alt_text || undefined,
        });
        continue;
      }
      const alt = item.ext_alt_text
        ? ` alt="${escape(item.ext_alt_text)}"`
        : "";
      html.push(`<p><img src="${escape(item.media_url_https)}"${alt}></p>`);
    } else if (item.type === "video" || item.type === "animated_gif") {
      const url = videoURL(item);
      if (isHTTP(url))
        html.push(
          `<p><a href="${escape(url)}">${item.type === "video" ? "Video" : "GIF"}</a></p>`
        );
    }
  }

  return html.join("\n");
}

// The post has no title, so the build takes one from its file's name: the
// tweet's first few words, without links, rather than its id, which would be
// every post's title otherwise. A tweet with no words (a lone picture) keeps
// its id.
const NAME_WORDS = 6;

function nameOf(tweet) {
  const words = unescape(tweet.full_text || "")
    .replace(/https?:\/\/\S+/g, " ")
    .match(/[\p{L}\p{N}][\p{L}\p{N}'’]*/gu);
  if (!words) return tweet.id_str;
  return words.slice(0, NAME_WORDS).join(" ");
}

function toEntry(tweet, find) {
  const refs = [];
  const html = toHTML(tweet, find, refs);
  if (!html.trim() && !refs.length) return null;
  const ms = new Date(tweet.created_at).valueOf();
  const date = Number.isFinite(ms) ? ms : undefined;
  const tags = [
    ...new Set(
      ((tweet.entities && tweet.entities.hashtags) || [])
        .map((tag) => tag && tag.text)
        .filter(Boolean)
    ),
  ];

  return {
    title: "",
    slug: nameOf(tweet),
    html,
    images: [],
    refs,
    page: false,
    draft: false,
    // The address the post has on the site, which a later import of a
    // newer archive finds to skip the posts that are already there
    permalink: "/status/" + tweet.id_str,
    tags,
    dateStamp: date,
    created: date,
    updated: date,
    metadata: {},
  };
}

function newer(a, b) {
  try {
    return BigInt(a) > BigInt(b);
  } catch (e) {
    return a > b;
  }
}

// The id of the first version of a tweet that has been edited, or null
function editChain(tweet) {
  const info = tweet.edit_info;
  if (!info) return null;
  if (info.edit && info.edit.initialTweetId)
    return String(info.edit.initialTweetId);
  if (info.initial && (info.initial.editTweetIds || []).length > 1)
    return tweet.id_str;
  return null;
}

// Why a tweet isn't imported, or null: "retweet", "reply" or "edited"
function skipReason(tweet, { owner, ids, latest }) {
  if (isRetweet(tweet)) return "retweet";
  const chain = editChain(tweet);
  if (chain && latest.get(chain) !== tweet.id_str) return "edited";
  const to = tweet.in_reply_to_user_id_str;
  if (
    to &&
    !(owner && to === owner) &&
    !ids.has(String(tweet.in_reply_to_status_id_str))
  )
    return "reply";
  return null;
}

// Without data/account.js (a tweets file uploaded on its own, perhaps one
// part of a big archive), the owner's id is the account a reply to a tweet in
// the archive answers, since every tweet in it is the owner's. With it, a
// self-reply whose tweet is in another part is still kept.
function ownerFrom(tweets, ids) {
  for (const tweet of tweets)
    if (
      tweet.in_reply_to_user_id_str &&
      ids.has(String(tweet.in_reply_to_status_id_str))
    )
      return String(tweet.in_reply_to_user_id_str);
  return null;
}

// The tweets that are the person's own writing, oldest first. skipped, if
// given, is filled with how many were left out for each reason.
function select(tweets, owner, skipped = {}) {
  const unique = new Map();
  for (const tweet of tweets) unique.set(tweet.id_str, tweet);
  const all = [...unique.values()];

  const ids = new Set(unique.keys());
  const context = {
    owner: owner || ownerFrom(all, ids),
    ids,
    latest: new Map(),
  };
  for (const tweet of all) {
    const chain = editChain(tweet);
    if (!chain) continue;
    const current = context.latest.get(chain);
    if (!current || newer(tweet.id_str, current))
      context.latest.set(chain, tweet.id_str);
  }

  return all
    .filter((tweet) => {
      const reason = skipReason(tweet, context);
      if (reason) skipped[reason] = (skipped[reason] || 0) + 1;
      return !reason;
    })
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
}

// Finds the archive's file for a photo, by its name in data/tweets_media, as
// { archive, name, size } or null. Only used as a key: a name never becomes a
// path.
function finder(archives) {
  const files = new Map();

  archives.forEach((archive, index) => {
    for (const name of archive.names("")) {
      const match = MEDIA.exec(name);
      if (match && !files.has(match[2]))
        files.set(match[2], { archive: index, name });
    }
  });

  return function find(file) {
    const found = files.get(file);
    if (!found) return null;
    const size = archives[found.archive].entries.get(
      found.name
    ).uncompressedSize;
    return size > MAX_IMAGE_BYTES ? null : { ...found, size };
  };
}

// The files in the archives that match, in the order of their part numbers
function filesMatching(archives, pattern) {
  const number = (name) => Number(pattern.exec(name)[3] || 0);
  return archives
    .flatMap((archive, index) =>
      archive
        .names("")
        .filter((name) => pattern.test(name))
        .map((name) => ({ archive, index, name }))
    )
    .sort(
      (a, b) =>
        number(a.name) - number(b.name) ||
        a.index - b.index ||
        (a.name < b.name ? -1 : 1)
    );
}

// archives: an opened Archive (helper/archive.js) for each zip, in the order
// they were uploaded
async function main(archives, outputDirectory, status) {
  await fs.emptyDir(outputDirectory);
  status("Reading X archive");

  const tweets = [];
  // One at a time: spreading a big file's tweets into push() overflows the
  // call stack
  for (const { archive, name } of filesMatching(archives, TWEETS)) {
    lifecycle.check();
    const text = (await archive.buffer(name, MAX_SCRIPT_BYTES)).toString(
      "utf8"
    );
    for (const tweet of tweetsIn(text)) tweets.push(tweet);
  }
  if (!tweets.length) throw new Error(NO_TWEETS);

  let account = null;
  for (const { archive, name } of filesMatching(archives, ACCOUNT)) {
    if (account) break;
    account = accountID((await archive.buffer(name, 1024 * 1024)).toString());
  }

  lifecycle.check();
  const find = finder(archives);
  const entries = select(tweets, account)
    .map((tweet) => toEntry(tweet, find))
    .filter(Boolean);
  if (!entries.length)
    throw new Error("No tweets of your own found to import.");

  return importEntries(entries, outputDirectory, status, {
    prepare: archiveImages.preparer(archives, entries),
  });
}

module.exports = main;
module.exports.parseScript = parseScript;
module.exports.tweetsIn = tweetsIn;
module.exports.toHTML = toHTML;
module.exports.toEntry = toEntry;
module.exports.nameOf = nameOf;
module.exports.select = select;
