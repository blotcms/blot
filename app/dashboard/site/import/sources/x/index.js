const fs = require("fs-extra");
const readZip = require("dashboard/site/import/helper/read_zip");
const plainText = require("dashboard/site/import/helper/plain_text");
const importEntries = require("dashboard/site/import/helper/import_entries");
const lifecycle = require("dashboard/site/import/lifecycle");

// An X (Twitter) archive (Settings → Your account → Download an archive of
// your data) is a zip with data/tweets.js, or data/tweets-part1.js and so on
// for a big account, and data/account.js, beside a tweets_media folder that is
// far too big to upload and is never read. A tweets file is JavaScript, not
// JSON: `window.YTD.tweets.part0 = [ { "tweet": { ... } }, ... ]` (some
// archives say `window.YTD.tweet.part0`, and copies kept by tools such as
// tweetback start `module.exports = [`). A person can upload data/tweets.js
// on its own when the whole archive is over the upload limit, so the importer
// takes either that file or the zip.
//
// Each tweet of the person's own becomes one short post, with no title. These
// are left out, because they are not the person's writing:
//   - retweets
//   - replies to other accounts. A reply is kept when it is to the archive's
//     owner (the account id in data/account.js, if the zip has it) or to
//     another tweet in the archive (the archive holds only the owner's own
//     tweets, so that is a self-reply, a thread), which also covers a lone
//     tweets.js upload.
//   - every version of an edited tweet but the latest (the archive has each
//     version as a tweet of its own)
// Photos are linked as images, for the import to download; a video or GIF is
// linked, not downloaded.

const TWEET_FILES = ["data/tweets.js"];
for (let part = 0; part <= 20; part++)
  TWEET_FILES.push(`data/tweets-part${part}.js`);
const ACCOUNT_FILE = "data/account.js";

const NO_TWEETS =
  "No tweets found. Upload the data/tweets.js file from your X archive, or the archive's .zip file.";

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
      "This file isn't an X tweets file. Upload the data/tweets.js file from your X archive.",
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

function accountID(text) {
  try {
    const first = parseScript(text)[0];
    const account = first && (first.account || first);
    return account && account.accountId ? String(account.accountId) : null;
  } catch (e) {
    return null;
  }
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

// The tweet's text and media as HTML
function toHTML(tweet) {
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

function toEntry(tweet) {
  const html = toHTML(tweet);
  if (!html.trim()) return null;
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

async function readSource(sourceFile) {
  const handle = await fs.open(sourceFile, "r");
  const head = Buffer.alloc(4);
  try {
    await fs.read(handle, head, 0, 4, 0);
  } finally {
    await fs.close(handle);
  }

  if (head[0] === 0x50 && head[1] === 0x4b) {
    const files = await readZip(sourceFile, {
      only: [...TWEET_FILES, ACCOUNT_FILE],
    });
    const found = TWEET_FILES.filter((name) => files.has(name));
    if (!found.length) throw new Error(NO_TWEETS);
    return {
      scripts: found.map((name) => files.get(name).toString("utf8")),
      account: files.has(ACCOUNT_FILE)
        ? accountID(files.get(ACCOUNT_FILE).toString("utf8"))
        : null,
    };
  }

  return { scripts: [await fs.readFile(sourceFile, "utf8")], account: null };
}

async function main(sourceFile, outputDirectory, status) {
  await fs.emptyDir(outputDirectory);
  status("Reading X archive");

  const { scripts, account } = await readSource(sourceFile);
  lifecycle.check();
  const tweets = [];
  // One at a time: spreading a big file's tweets into push() overflows the
  // call stack
  for (const script of scripts)
    for (const tweet of tweetsIn(script)) tweets.push(tweet);
  if (!tweets.length) throw new Error(NO_TWEETS);

  const entries = select(tweets, account).map(toEntry).filter(Boolean);
  if (!entries.length)
    throw new Error("No tweets of your own found to import.");

  return importEntries(entries, outputDirectory, status);
}

module.exports = main;
module.exports.parseScript = parseScript;
module.exports.tweetsIn = tweetsIn;
module.exports.toHTML = toHTML;
module.exports.toEntry = toEntry;
module.exports.nameOf = nameOf;
module.exports.select = select;
