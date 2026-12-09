const { posix } = require("path");
const plainText = require("./plain_text");
const { BATCH_BYTES } = require("./archive_images");

// What the importers of Meta's "Download your information" exports
// (sources/instagram, sources/threads) share. Both are zips of JSON files and
// the media they name, whose posts are turned into entries the same way:
//
//   { caption, time, uris }   a post's words, its time in ms and the paths
//                             its photos have in the zips
//
// entry() makes the entry for one, with its photos as refs to files in the
// archives, which helper/archive_images.js reads as the entry is written.

const IMAGE = /\.(jpe?g|png|gif|webp)$/i;

// A JSON file is read whole
const MAX_JSON_BYTES = 64 * 1024 * 1024;

// A photo bigger than this is left out
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;

// Meta writes each UTF-8 byte of a string as one \u00XX escape, so a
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

module.exports = {
  repair,
  captionHtml,
  hashtags,
  seconds,
  parse,
  finder,
  nameOf,
  entry,
};
