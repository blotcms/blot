const fs = require("fs-extra");
const { posix } = require("path");
const plainText = require("dashboard/site/import/helper/plain_text");
const importEntries = require("dashboard/site/import/helper/import_entries");
const lifecycle = require("dashboard/site/import/lifecycle");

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
const IMAGE = /\.(jpe?g|png|gif|webp)$/i;

const NO_POSTS =
  "This zip has no posts. When you request your export from Instagram, choose JSON as the format, and upload the .zip file without unzipping it.";

// The posts' JSON is read whole
const MAX_JSON_BYTES = 64 * 1024 * 1024;

// A photo bigger than this is left out. The photos of the posts being written
// are read together, up to BATCH_BYTES of them (uncompressed) and BATCH_FILES,
// so the heap stays small
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const BATCH_BYTES = 48 * 1024 * 1024;
const BATCH_FILES = 100;

// Instagram writes each UTF-8 byte of a string as one \u00XX escape, so a
// parsed string holds the bytes as characters. Anything that already holds a
// character above U+00FF, or isn't valid UTF-8 as bytes, is left as it is.
function repair(value) {
  if (typeof value !== "string") return "";
  for (let i = 0; i < value.length; i++)
    if (value.charCodeAt(i) > 0xff) return value;
  const fixed = Buffer.from(value, "latin1").toString("utf8");
  return fixed.includes("�") ? value : fixed;
}

// A caption as paragraphs, keeping its line breaks
function captionHtml(caption) {
  return caption
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map(
      (paragraph) =>
        "<p>" + plainText(paragraph).replace(/\n/g, "<br>") + "</p>"
    )
    .join("\n");
}

function hashtags(caption) {
  const tags = new Set();
  const pattern = /(^|[^\p{L}\p{N}_&])#([\p{L}\p{N}_]+)/gu;
  let match;
  while ((match = pattern.exec(caption))) tags.add(match[2]);
  return [...tags];
}

function seconds(value) {
  return Number.isFinite(value) && value > 0 ? value * 1000 : undefined;
}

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

// The posts in one of the archives' JSON files, as { caption, time, uris }
// for each. A file that isn't JSON has no posts.
async function parse(archive, path, convert) {
  let json;
  try {
    json = JSON.parse(
      (await archive.buffer(path, MAX_JSON_BYTES)).toString("utf8")
    );
  } catch (error) {
    if (error instanceof SyntaxError) return [];
    throw error;
  }
  return convert(json);
}

// Finds the file a path in the export names, in any of the archives, as
// { archive, name, size } or null. The path is the file's exactly, or the end
// of it when the zip has a folder above it. Only used as a key: its name never
// becomes a path, and a name that isn't a plain image file is not looked up.
function finder(archives) {
  const byBase = new Map();

  archives.forEach((archive, index) => {
    for (const name of archive.names("")) {
      if (!IMAGE.test(name)) continue;
      const base = posix.basename(name);
      if (!byBase.has(base)) byBase.set(base, []);
      byBase.get(base).push({ archive: index, name });
    }
  });

  return function find(uri) {
    if (typeof uri !== "string" || !IMAGE.test(uri)) return null;

    let found = null;
    for (let index = 0; !found && index < archives.length; index++)
      if (archives[index].has(uri)) found = { archive: index, name: uri };

    if (!found)
      found = (byBase.get(posix.basename(uri)) || []).find((candidate) =>
        candidate.name.endsWith("/" + uri)
      );

    if (!found) return null;

    const size = archives[found.archive].entries.get(
      found.name
    ).uncompressedSize;
    return size > MAX_IMAGE_BYTES ? null : { ...found, size };
  };
}

// The post has no title, so the build takes one from its file's name: the
// caption's first few words, without their # and @, or "Photo". The
// same post in a later export gets the same name, so its files are the same.
const NAME_WORDS = 6;

function nameOf(caption) {
  const words = caption
    .replace(/https?:\/\/\S+/g, " ")
    .match(/[\p{L}\p{N}][\p{L}\p{N}'’]*/gu);
  return words ? words.slice(0, NAME_WORDS).join(" ") : "Photo";
}

// The entry for a post. Its photos are refs to files in the archives, which
// are read when the entry is written (see main).
function entry(post, find) {
  // A post's photos are read together, so past one batch's worth the rest
  // are left out
  const refs = [];
  let bytes = 0;
  for (const uri of post.uris) {
    const ref = find(uri);
    if (!ref || (refs.length && bytes + ref.size > BATCH_BYTES)) continue;
    bytes += ref.size;
    refs.push({ ...ref, base: posix.basename(uri) });
  }
  const html = captionHtml(post.caption);
  if (!html && !refs.length) return null;

  return {
    title: "",
    slug: nameOf(post.caption),
    html,
    images: [],
    refs,
    page: false,
    draft: false,
    tags: hashtags(post.caption),
    dateStamp: post.time,
    created: post.time,
    updated: post.time,
    metadata: {},
  };
}

// The entries in order, in groups whose photos are read together. Each entry
// gets the number of its group as batch, and each group is a list of them.
function batched(entries) {
  const batches = [];
  let bytes = 0;
  let files = 0;

  for (const made of entries) {
    const size = made.refs.reduce((sum, ref) => sum + ref.size, 0);
    if (
      !batches.length ||
      bytes + size > BATCH_BYTES ||
      files + made.refs.length > BATCH_FILES
    ) {
      batches.push([]);
      bytes = 0;
      files = 0;
    }
    bytes += size;
    files += made.refs.length;
    made.batch = batches.length - 1;
    batches[made.batch].push(made);
  }

  return batches;
}

// Reads the photos of some entries, a zip at a time, into a Map of
// "<archive>:<name>" to its bytes
async function load(archives, group) {
  const wanted = archives.map(() => new Set());
  for (const made of group)
    for (const ref of made.refs) wanted[ref.archive].add(ref.name);

  const data = new Map();
  for (let index = 0; index < archives.length; index++) {
    lifecycle.check();
    await archives[index].each([...wanted[index]], async (name, local) => {
      lifecycle.check();
      data.set(index + ":" + name, await fs.readFile(local));
    });
  }
  return data;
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

  // The photos of a group of posts are read when the first of them is
  // written, and let go when the next group's are
  const batches = batched(entries);
  let loaded = { batch: -1, data: new Map() };

  async function prepare(made) {
    if (loaded.batch !== made.batch) {
      loaded = { batch: -1, data: new Map() };
      loaded = {
        batch: made.batch,
        data: await load(archives, batches[made.batch]),
      };
    }

    for (const ref of made.refs) {
      const data = loaded.data.get(ref.archive + ":" + ref.name);
      if (data) made.images.push({ name: ref.base, data });
    }
    delete made.refs;
    return made;
  }

  return importEntries(entries, outputDirectory, status, { prepare });
}

module.exports = main;
module.exports.repair = repair;
module.exports.hashtags = hashtags;
module.exports.nameOf = nameOf;
module.exports.batched = batched;
