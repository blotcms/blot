const fs = require("fs-extra");
const { posix } = require("path");
const importEntries = require("dashboard/site/import/helper/import_entries");
const lifecycle = require("dashboard/site/import/lifecycle");

// A Flickr export (Settings → Your Flickr data → Request my Flickr data) is
// several zips: an account zip of JSON files and one or more data-download-N
// zips of the photos and videos. The JSON has one photo_<id>.json for each
// photo or video:
//
//   { id, name, description (simple HTML), date_taken: "2010-03-07 16:36:07",
//     date_imported, photopage: "https://www.flickr.com/photos/<user>/<id>/",
//     original, privacy: "public" | "private" | "friends" | "family" |
//     "friends & family", tags: [{ tag, machine_tag }], albums: [{ id, title }],
//     geo, comments... }
//
// and albums.json ({ albums: [{ title, photos: [...] }] }), which also names
// the albums a photo is in. The files are named <title>_<id>_o.jpg.
//
// A photo becomes a post only when its privacy is exactly "public": private,
// friends and family photos, and any photo with no privacy, are left out. The
// photo's file is found in any of the zips by the id in its name, which is
// only ever used as a key, never as a path. Videos are not imported: no job
// in the sandbox checks them, so only JPEG, PNG, GIF and WebP images are kept,
// each decoded and encoded again in the sandbox (helper/local_images.js).
// The description's HTML is parsed only in the sandbox (the importer's
// download and Markdown steps).
//
// An account can have tens of thousands of photos, so the JSON is read a file
// at a time into small records, and the photos of the posts being written are
// read a group at a time, as the Instagram importer does.

const PHOTO_JSON = /(^|\/)photo_(\d+)\.json$/i;
const ALBUMS_JSON = /(^|\/)albums\.json$/i;
const IMAGE = /\.(jpe?g|png|gif|webp)$/i;
// <title>_<id>_o.jpg, <id>_o.jpg or <title>_<id>.jpg
const IMAGE_ID = /(?:^|_)(\d{4,})(?:_o)?\.[a-z0-9]+$/i;
// What Flickr links to a photo's page with
const PHOTO_PAGE = /^https?:\/\/(www\.)?flickr\.com\/photos\/[^\s"'<>]+$/i;

const NO_POSTS =
  "These zips have no public photos. Choose the account zip of JSON files and the zips of photos Flickr emailed, without unzipping them.";

const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_ALBUMS_BYTES = 64 * 1024 * 1024;
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const BATCH_BYTES = 48 * 1024 * 1024;
const BATCH_FILES = 100;
const NAME_WORDS = 6;

// A title the camera or phone gave, which says nothing: IMG_1234, DSC01234,
// 20190304_121212, a bare number or a file name
const DEFAULT_TITLE =
  /^(?:(?:img|dsc|dscn|dscf|dsci|pict|pic|photo|image|mvi|gopr|gp|p|dji|cimg|sam|snv|_dsc|_mg|_img)[-_ .]?\d+(?:[-_ ]\d+)?|\d[\d_\- .]*|.*\.(?:jpe?g|png|gif|tiff?|heic|mov|mp4))$/i;

function isDefaultTitle(name) {
  return !name || DEFAULT_TITLE.test(name);
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

// Flickr writes "2010-03-07 16:36:07", a time with no zone, and "0000-00-00
// 00:00:00" for a photo with no date
function time(value) {
  if (typeof value !== "string") return undefined;
  const match = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d):(\d\d)/.exec(value);
  if (!match || match[1] === "0000") return undefined;
  const stamp = Date.UTC(
    +match[1],
    +match[2] - 1,
    +match[3],
    +match[4],
    +match[5],
    +match[6]
  );
  return Number.isFinite(stamp) ? stamp : undefined;
}

// The description's HTML, with its line breaks kept. It is parsed in the
// sandbox later, not here.
function descriptionHtml(description) {
  const html = text(description);
  if (!html) return "";
  return "<p>" + html.replace(/(<br\s*\/?>)?[ \t]*\r?\n/gi, "<br>\n") + "</p>";
}

// The description's first few words, for a name: tags and links dropped
function nameOf(description) {
  const words = text(description)
    .replace(/<[^>]*>/g, " ")
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39);/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .match(/[\p{L}\p{N}][\p{L}\p{N}'’]*/gu);
  return words ? words.slice(0, NAME_WORDS).join(" ") : "Photo";
}

function link(url) {
  return typeof url === "string" && PHOTO_PAGE.test(url.trim())
    ? url.trim()
    : "";
}

// Tags and albums, each once whatever its case
function tagsOf(post, albumTitles) {
  const seen = new Map();
  const add = (value) => {
    const tag = text(value).replace(/\s+/g, " ");
    if (tag && !seen.has(tag.toLowerCase())) seen.set(tag.toLowerCase(), tag);
  };
  for (const tag of Array.isArray(post.tags) ? post.tags : []) {
    if (typeof tag === "string") add(tag);
    else if (tag && typeof tag === "object" && !tag.machine_tag) add(tag.tag);
  }
  for (const album of Array.isArray(post.albums) ? post.albums : [])
    if (album && typeof album === "object") add(album.title);
  for (const title of albumTitles || []) add(title);
  return [...seen.values()];
}

// The small record kept for a photo's JSON file, or null when the photo is
// not public
function record(post, albumTitles) {
  if (!post || typeof post !== "object" || Array.isArray(post)) return null;
  if (post.privacy !== "public") return null;

  const id = String(post.id || "").replace(/\D/g, "");
  if (!id) return null;

  const name = text(post.name || post.title);
  const plain = isDefaultTitle(name);
  const stamp = time(post.date_taken) || time(post.date_imported);

  return {
    id,
    title: plain ? "" : name,
    name: plain ? nameOf(post.description) : name,
    description: descriptionHtml(post.description),
    url: link(post.photopage),
    time: stamp,
    tags: tagsOf(post, albumTitles),
  };
}

// albums.json as a Map of a photo's id to the titles of its albums. Its
// photos are ids or addresses ending in the id.
function albumsOf(json) {
  const map = new Map();
  const albums = json && Array.isArray(json.albums) ? json.albums : [];
  for (const album of albums) {
    if (!album || typeof album !== "object" || !text(album.title)) continue;
    for (const photo of Array.isArray(album.photos) ? album.photos : []) {
      const match = /(\d+)\/?$/.exec(String(photo));
      if (!match) continue;
      if (!map.has(match[1])) map.set(match[1], []);
      map.get(match[1]).push(text(album.title));
    }
  }
  return map;
}

// The photo files in all the zips, by the id in their names: a Map of id to
// { archive, name, size, base }. A name that isn't a plain image file, or is
// too big, is left out. Names are only keys.
function imageIndex(archives) {
  const byId = new Map();
  archives.forEach((archive, index) => {
    for (const name of archive.names("")) {
      const base = posix.basename(name);
      if (!IMAGE.test(base)) continue;
      const match = IMAGE_ID.exec(base);
      if (!match || byId.has(match[1])) continue;
      const size = archive.entries.get(name).uncompressedSize;
      if (size > MAX_IMAGE_BYTES) continue;
      byId.set(match[1], { archive: index, name, size, base });
    }
  });
  return byId;
}

function entry(made, file) {
  const html = [
    made.description,
    made.url ? `<p><a href="${made.url}">On Flickr</a></p>` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    title: made.title,
    slug: made.name,
    html,
    images: [],
    refs: [file],
    page: false,
    draft: false,
    tags: made.tags,
    permalink: "/photos/" + made.id,
    dateStamp: made.time,
    created: made.time,
    updated: made.time,
    metadata: made.url ? { flickr: made.url } : {},
  };
}

// The entries in order, in groups whose photos are read together. Each entry
// gets the number of its group as batch.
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

async function readJSON(archive, name, max) {
  try {
    return JSON.parse((await archive.buffer(name, max)).toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

// archives: an opened Archive (helper/archive.js) for each zip, in the order
// they were uploaded
async function main(archives, outputDirectory, status) {
  await fs.emptyDir(outputDirectory);
  status("Reading Flickr export");

  const albums = new Map();
  for (const archive of archives)
    for (const name of archive.names("").filter((n) => ALBUMS_JSON.test(n))) {
      lifecycle.check();
      const found = albumsOf(await readJSON(archive, name, MAX_ALBUMS_BYTES));
      for (const [id, titles] of found)
        albums.set(id, (albums.get(id) || []).concat(titles));
    }

  const images = imageIndex(archives);
  const seen = new Set();
  const entries = [];
  let notPublic = 0;
  let noFile = 0;

  for (const archive of archives) {
    const names = archive
      .names("")
      .filter(
        (name) =>
          PHOTO_JSON.test(name) &&
          archive.entries.get(name).uncompressedSize <= MAX_JSON_BYTES
      );

    await archive.each(names, async (name, local) => {
      lifecycle.check();
      let post;
      try {
        post = JSON.parse(await fs.readFile(local, "utf8"));
      } catch (error) {
        if (error instanceof SyntaxError) return;
        throw error;
      }
      if (post && typeof post === "object" && !post.id)
        post = { ...post, id: PHOTO_JSON.exec(name)[2] };

      const made = record(post, albums.get(String(post && post.id)));
      if (!made) {
        notPublic++;
        return;
      }
      if (seen.has(made.id)) return;
      seen.add(made.id);
      const file = images.get(made.id);
      if (!file) {
        noFile++;
        return;
      }
      entries.push(entry(made, file));
    });
  }

  if (!entries.length) throw new Error(NO_POSTS);
  status(
    `Found ${entries.length} public photos` +
      (notPublic ? `, leaving out ${notPublic} that aren't public` : "") +
      (noFile ? `, ${noFile} without a photo file` : "")
  );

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
    return made.images.length ? made : null;
  }

  return importEntries(entries, outputDirectory, status, { prepare });
}

module.exports = main;
module.exports.record = record;
module.exports.nameOf = nameOf;
module.exports.isDefaultTitle = isDefaultTitle;
module.exports.time = time;
module.exports.albumsOf = albumsOf;
module.exports.batched = batched;
