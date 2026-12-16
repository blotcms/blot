const crypto = require("crypto");
const cheerio = require("cheerio");
const sharp = require("sharp");
const config = require("../../config");
const assets = require("../../storage/assets");
const ensure = require("../../helper/ensure");
const folder = require("../../storage/folder");
const BLOT_CDN_TOKEN = require("../../blog/render/replaceFolderLinks/cdnToken");
const unwrapFolderLink = require("../../blog/render/replaceFolderLinks/unwrapFolderLink");
const {
  pathPartOf,
  decodeFolderPath,
} = require("../../blog/render/replaceFolderLinks/shared");

// Photos on a card are at most this wide or tall
const SIZE = 1200;
const JPEG_QUALITY = 85;

// Beside each photo's JPEG, smaller WebP copies at these widths, for the
// card's srcset (models/discover/list.js): the column is about 335px on a
// phone and up to about 600px on a computer, and a photo shares a row's
// width with the others, so most screens need one of these rather than the
// 1200px JPEG, which stays the fallback and the largest size
const WIDTHS = [480, 960];
const WEBP_QUALITY = 80;

// A card shows up to this many photos
const MAX_PHOTOS = 4;

// The confirm page offers no more than this many of a post's images
const MAX_CANDIDATES = 24;

// Discover's own derived photos, under each blog's assets. No sweep lists
// this directory (storage/sweep/references.js names the ones it does), and
// blog deletion removes it with the rest of the blog's assets.
const DIRECTORY = "_discover";

// A generated asset of the blog: _image_cache/<uuid>.jpg, _thumbnails/...
const ASSET_PATH = /^_[\w-]+\/[\w./-]+$/;

function prefix(blogID) {
  return config.cdn.origin + "/" + blogID + "/";
}

// A file of the blog's folder linked from a post, such as the photo of a
// post which is an image file: <blogID>/folder/v-<hash><path>, the link
// app/build/plugins/folderAssets bakes without its %%BLOT_CDN%% token, which
// is also its path on the CDN.
function folderSourceOf(blogID, src) {
  const linked = unwrapFolderLink(src, blogID);
  if (!linked) return null;

  const path = decodeFolderPath(pathPartOf(linked));
  if (path.split("/").indexOf("..") !== -1) return null;

  const start = BLOT_CDN_TOKEN + "/" + blogID + "/folder/v-";

  // Posts built before #2695 have %%BLOT_CDN%%/folder/v-<hash>/<blogID><path>
  const version =
    src.indexOf(start) === 0
      ? src.slice(start.length).split("/")[0]
      : src.slice((BLOT_CDN_TOKEN + "/folder/v-").length).split("/")[0];

  // folderAssets bakes v-pending for an image missing from the folder
  if (version === "pending") return null;

  return blogID + "/folder/v-" + version + pathPartOf(linked);
}

function isFolderSource(blogID, source) {
  return source.indexOf(blogID + "/folder/v-") === 0;
}

// The decoded path in the blog's folder of a folder source
function folderPathOf(blogID, source) {
  const rest = source.slice((blogID + "/folder/v-").length);
  return decodeFolderPath(rest.slice(rest.indexOf("/")));
}

// The source of an image URL in a post, or null for an image which isn't
// the blog's: the asset path of one of its generated assets on the CDN, or
// a file in its folder (see folderSourceOf). Only those are offered:
// Discover reads them from the storage bucket or the folder, so it never
// fetches a URL from a post.
function sourceOf(blogID, src) {
  if (typeof src !== "string") return null;

  const fromFolder = folderSourceOf(blogID, src);
  if (fromFolder) return fromFolder;

  const start = prefix(blogID);

  if (src.indexOf(start) !== 0) return null;

  const rel = src.slice(start.length).split(/[?#]/)[0];

  if (!ASSET_PATH.test(rel) || rel.split("/").indexOf("..") !== -1) return null;

  if (rel.indexOf(DIRECTORY + "/") === 0) return null;

  return rel;
}

// The asset paths of the images in an entry's HTML, in order, without
// duplicates
function candidates(blogID, entry) {
  ensure(blogID, "string");

  const html = (entry && entry.html) || "";

  if (!html) return [];

  const $ = cheerio.load(html);
  const found = [];

  $("img").each(function () {
    const rel = sourceOf(blogID, $(this).attr("src"));
    if (rel && found.indexOf(rel) === -1) found.push(rel);
  });

  return found.slice(0, MAX_CANDIDATES);
}

function url(blogID, rel) {
  if (isFolderSource(blogID, rel)) return config.cdn.origin + "/" + rel;
  return assets.url(blogID, rel);
}

// Whether the entry still shows the image at the source
function stillInEntry(blogID, entry, source) {
  if (!entry || !entry.html) return false;

  if (!isFolderSource(blogID, source))
    return entry.html.indexOf(prefix(blogID) + source) !== -1;

  if (entry.html.indexOf(BLOT_CDN_TOKEN + "/" + source) !== -1) return true;

  // The form baked before #2695
  const rest = source.slice((blogID + "/folder/v-").length);
  const slash = rest.indexOf("/");
  const old =
    BLOT_CDN_TOKEN +
    "/folder/v-" +
    rest.slice(0, slash) +
    "/" +
    blogID +
    rest.slice(slash);

  return entry.html.indexOf(old) !== -1;
}

// Whether a source is still there to derive a photo from
function exists(blogID, source) {
  if (isFolderSource(blogID, source))
    return folder.exists(blogID, folderPathOf(blogID, source));
  return assets.exists(blogID, source);
}

// The bytes of a source: a generated asset from the storage bucket, or a
// file from the blog's folder
function read(blogID, source) {
  if (isFolderSource(blogID, source))
    return folder.read(blogID, folderPathOf(blogID, source));
  return assets.read(blogID, source);
}

// background flattens transparency onto that colour: a screenshot is a PNG
// with a transparent background wherever the page has none of its own, which
// JPEG would make black
function resize(input, background) {
  const image = sharp(input).rotate();
  if (background) image.flatten({ background });
  return image
    .resize({
      width: SIZE,
      height: SIZE,
      fit: "inside",
      withoutEnlargement: true,
    })
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer({ resolveWithObject: true });
}

// The path of a photo's WebP copy at a width: <name>-<width>.webp beside
// <name>.jpg
function sizedPath(path, width) {
  return path.replace(/\.jpg$/, "-" + width + ".webp");
}

// Writes the photo's WebP copies narrower than it, from its JPEG (a
// Buffer). Resolves to the widths written, smallest first.
async function writeSizes(blogID, path, jpeg, width) {
  const written = [];

  for (const size of WIDTHS) {
    if (size >= width) break;
    const data = await sharp(jpeg)
      .resize({ width: size })
      .webp({ quality: WEBP_QUALITY })
      .toBuffer();
    await assets.write(blogID, sizedPath(path, size), data);
    written.push(size);
  }

  return written;
}

// Resizes an image (a Buffer), such as a screenshot of a site, into the
// blog's _discover directory. Resolves to
// { source: "", path, width, height, widths }.
async function deriveData(blogID, postID, input) {
  ensure(blogID, "string").and(postID, "string");

  const { data, info } = await resize(input, "#ffffff");
  const name = crypto
    .createHash("sha1")
    .update(data)
    .digest("hex")
    .slice(0, 16);
  const path = DIRECTORY + "/" + postID + "/" + name + ".jpg";

  await assets.write(blogID, path, data);
  const widths = await writeSizes(blogID, path, data, info.width);

  return { source: "", path, width: info.width, height: info.height, widths };
}

// Resizes each source into the blog's _discover directory. Resolves to
// [{ source, path, width, height, widths }] in the order given.
async function derive(blogID, postID, sources) {
  ensure(blogID, "string").and(postID, "string").and(sources, "array");

  const photos = [];

  for (const source of sources) {
    const input = await read(blogID, source);
    const { data, info } = await resize(input);

    const name = crypto
      .createHash("sha1")
      .update(source)
      .digest("hex")
      .slice(0, 16);

    const path = DIRECTORY + "/" + postID + "/" + name + ".jpg";

    await assets.write(blogID, path, data);
    const widths = await writeSizes(blogID, path, data, info.width);

    photos.push({
      source,
      path,
      width: info.width,
      height: info.height,
      widths,
    });
  }

  return photos;
}

// Deletes derived photos. A photo already gone is fine.
async function remove(blogID, photos) {
  for (const photo of photos || []) {
    if (!photo || typeof photo.path !== "string") continue;
    if (photo.path.indexOf(DIRECTORY + "/") !== 0) continue;
    await assets.remove(blogID, photo.path);
    for (const width of photo.widths || [])
      await assets.remove(blogID, sizedPath(photo.path, width));
  }
}

// The card's srcset for a photo: its WebP copies, then the JPEG at its own
// width. Empty for a photo with no copies, which shows the JPEG alone.
function srcset(blogID, photo) {
  if (!photo || !Array.isArray(photo.widths) || !photo.widths.length) return "";
  return photo.widths
    .map(
      (width) => url(blogID, sizedPath(photo.path, width)) + " " + width + "w"
    )
    .concat(url(blogID, photo.path) + " " + photo.width + "w")
    .join(", ");
}

module.exports = {
  candidates,
  derive,
  deriveData,
  exists,
  remove,
  sizedPath,
  srcset,
  writeSizes,
  stillInEntry,
  url,
  MAX_PHOTOS,
  DIRECTORY,
};
