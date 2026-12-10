const fs = require("fs-extra");
const importEntries = require("dashboard/site/import/helper/import_entries");
const archiveImages = require("dashboard/site/import/helper/archive_images");
const metaExport = require("dashboard/site/import/helper/meta_export");
const lifecycle = require("dashboard/site/import/lifecycle");

const { repair, seconds, parse, finder, entry } = metaExport;

// A Threads export (Accounts Centre → Your information and permissions →
// Download your information, with Threads chosen and JSON as the format) is a
// zip of JSON files and the media they name. Only the posts are read, in
//
//   threads/threads_and_replies.json   (under your_instagram_activity/ in an
//     export of an Instagram account that has Threads)
//
//   { text_post_app_text_posts: [ { media: [ { uri, creation_timestamp,
//     title, text_app_post: { is_reply } } ] } ] }
//
// This layout is not documented by Meta. It is the one the tools that read
// these exports (threads-cli, threads-recap, lifestream, blog.sh) agree on:
//
//   - every post is a list of media, even a post with none. A post with no
//     photo is one entry whose uri is empty or names a plain text file, and
//     whose title is the post's words. A post with photos or a video has an
//     entry for each, the words in the title of the first (the others'
//     titles are empty).
//   - text_app_post.is_reply is true for a reply, which is left out: this
//     importer keeps the person's own posts, not what they said to others.
//     A reply to one's own post is marked the same way, so a thread of
//     replies to oneself is not kept either.
//   - the time of a post is the earliest creation_timestamp of its media, in
//     seconds.
//   - strings are UTF-8 bytes written as \u00XX escapes, as in Instagram's
//     exports (helper/meta_export.js repairs them).
//
// The media is in the same zip (media/posts/...), or in another when Meta
// splits a big export, so the importer is given every zip's Archive and
// looks for each file in all of them, as the Instagram importer does. Videos
// are not imported: only JPEG, PNG, GIF and WebP images are kept, each decoded
// and encoded again in the sandbox (helper/local_images.js). The export has no
// addresses for posts, so none is kept. Likes, followers, messages and the
// rest are never opened.
const POSTS = /(^|\/)threads_and_replies\.json$/i;
const POSTS_HTML = /(^|\/)threads_and_replies\.html$/i;

const NO_POSTS =
  "This zip has no Threads posts. When you request your export from Meta, choose Threads, choose JSON as the format, and upload the .zip file without unzipping it.";

const HTML_EXPORT =
  "This export is in HTML. Request it again from Meta, choose JSON as the format, and upload the .zip file without unzipping it.";

// A threads_and_replies.json as { caption, time, uris } for each post of the
// person's own
function fromPosts(json) {
  const list = json && json.text_post_app_text_posts;
  if (!Array.isArray(list)) return [];

  const posts = [];
  for (const post of list) {
    if (!post || typeof post !== "object") continue;
    const media = (Array.isArray(post.media) ? post.media : []).filter(
      (item) => item && typeof item === "object"
    );
    if (
      media.some(
        (item) => item.text_app_post && item.text_app_post.is_reply === true
      )
    )
      continue;

    const first = media.find((item) => repair(item.title).trim());
    const times = media
      .map((item) => item.creation_timestamp)
      .filter((time) => Number.isFinite(time) && time > 0);

    posts.push({
      caption: (first ? repair(first.title) : repair(post.title)).trim(),
      time: seconds(
        times.length ? Math.min(...times) : post.creation_timestamp
      ),
      uris: media
        .map((item) => item.uri)
        .filter((uri) => typeof uri === "string" && uri),
    });
  }
  return posts;
}

// archives: an opened Archive (helper/archive.js) for each zip, in the order
// they were uploaded
async function main(archives, outputDirectory, status) {
  await fs.emptyDir(outputDirectory);
  status("Reading Threads export");

  const files = archives.flatMap((archive) =>
    archive
      .names("")
      .filter((name) => POSTS.test(name))
      .map((name) => ({ archive, name }))
  );

  if (
    !files.length &&
    archives.some((archive) =>
      archive.names("").some((name) => POSTS_HTML.test(name))
    )
  )
    throw new Error(HTML_EXPORT);

  const posts = [];
  for (const { archive, name } of files) {
    lifecycle.check();
    for (const post of await parse(archive, name, fromPosts)) posts.push(post);
  }

  const find = finder(archives);
  const entries = [];
  for (const post of posts) {
    lifecycle.check();
    const made = entry(post, find);
    if (made) entries.push(made);
  }

  if (!entries.length) throw new Error(NO_POSTS);

  return importEntries(entries, outputDirectory, status, {
    prepare: archiveImages.preparer(archives, entries),
  });
}

module.exports = main;
module.exports.fromPosts = fromPosts;
