const fs = require("fs-extra");
const importEntries = require("dashboard/site/import/helper/import_entries");
const lifecycle = require("dashboard/site/import/lifecycle");
const metaExport = require("dashboard/site/import/helper/meta_export");
const { repair, seconds, parse, finder, entry } = metaExport;
const archiveImages = require("dashboard/site/import/helper/archive_images");

// An Instagram export (Accounts Centre → Your information and permissions →
// Download your information, in JSON) is a zip of JSON files and the media
// they name. Only the posts are read, in one of two layouts:
//
//   posts_1.json, posts_2.json...   (your_instagram_activity/content/ in a
//     recent export, content/ in an older one) an array of
//     { title, creation_timestamp, media: [{ uri, title, creation_timestamp }] }
//     whose strings are UTF-8 bytes written as \u00XX escapes (see repair)
//
//   media.json   (the 2020 layout) { photos: [{ caption, taken_at, path }] },
//     with proper UTF-8. Its stories and profile pictures are never read.
//
// Instagram splits a big export into several zips, often the JSON in one and
// the media in the others, so the importer is given every zip's Archive
// (helper/archive.js) and looks for each file in all of them. Only the posts'
// JSON and the images they name are read, a few posts' images at a time, so
// neither the export nor its media is ever held in memory or on disk whole.
//
// Stories, reels, messages, followers and the rest of the archive are never
// opened. The export has no public URLs and no post addresses: a media file's
// path in the zip is the only name it has. Videos are not imported: no job in
// the sandbox checks them, so only JPEG, PNG, GIF and WebP images are kept,
// each decoded and encoded again in the sandbox (helper/local_images.js).

const POSTS = /(^|\/)posts_(\d+)\.json$/i;
const LEGACY = /(^|\/)media\.json$/i;

const NO_POSTS =
  "This zip has no posts. When you request your export from Instagram, choose JSON as the format, and upload the .zip file without unzipping it.";

// A posts_*.json file as { caption, time, uris } for each post
function fromPosts(json) {
  if (!Array.isArray(json)) return [];
  return json
    .filter((post) => post && typeof post === "object")
    .map((post) => {
      const media = (Array.isArray(post.media) ? post.media : []).filter(
        (item) => item && typeof item === "object"
      );
      const first = media.find((item) => repair(item.title).trim());
      return {
        caption:
          repair(post.title).trim() || (first ? repair(first.title) : ""),
        time:
          seconds(post.creation_timestamp) ||
          seconds(media[0] && media[0].creation_timestamp),
        uris: media.map((item) => item.uri).filter((uri) => uri),
      };
    });
}

// The 2020 layout's media.json: its photos, as above
function fromLegacy(json) {
  if (!json || !Array.isArray(json.photos)) return [];
  return json.photos
    .filter((photo) => photo && typeof photo === "object" && photo.path)
    .map((photo) => {
      const time = Date.parse(photo.taken_at);
      return {
        caption: typeof photo.caption === "string" ? photo.caption.trim() : "",
        time: Number.isFinite(time) ? time : undefined,
        uris: [photo.path],
      };
    });
}

// archives: an opened Archive (helper/archive.js) for each zip, in the order
// they were uploaded
async function main(archives, outputDirectory, status) {
  await fs.emptyDir(outputDirectory);
  status("Reading Instagram export");

  const sorted = (pattern) =>
    archives
      .flatMap((archive, index) =>
        archive
          .names("")
          .filter((path) => pattern.test(path))
          .map((path) => ({ archive, index, path }))
      )
      .sort((a, b) => {
        const number = (path) => Number(pattern.exec(path)[2] || 0);
        return (
          number(a.path) - number(b.path) ||
          a.index - b.index ||
          (a.path < b.path ? -1 : 1)
        );
      });

  const posts = [];
  for (const { archive, path } of sorted(POSTS))
    for (const post of await parse(archive, path, fromPosts)) posts.push(post);
  for (const { archive, path } of sorted(LEGACY))
    for (const post of await parse(archive, path, fromLegacy)) posts.push(post);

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
module.exports.repair = metaExport.repair;
module.exports.hashtags = metaExport.hashtags;
module.exports.nameOf = metaExport.nameOf;
module.exports.batched = archiveImages.batched;
