const assets = require("../../../storage/assets");
const { randomUUID: uuid } = require("crypto");
const join = require("path").join;
const fs = require("fs-extra");
const cache_folder_name = "_image_cache";
const resize = require("./resize");
const extname = require("path").extname;
const basename = require("path").basename;
const debug = require("debug")("blot:entry:build:plugins:image");
const makeSlug = require("../../../helper/makeSlug");
const removeDiacritics = require("../../../helper/removeDiacritics");
const Url = require("url");
const Thumbnails = require("../../thumbnail/seed");

// Only cache images with the following file extensions
// We only resize and optimize JPG and PNG.
const EXTENSION_WHITELIST = [".jpg", ".jpeg", ".png", ".gif", ".webp", ".svg"];

// Decodes percent-escapes, leaving the string alone if it is malformed
// (e.g. a lone "%" or a sequence cut off mid-character).
function safeDecode(string) {
  try {
    return decodeURIComponent(string);
  } catch (e) {
    return string;
  }
}

// The slug used to name a cached image, from the <img> src. The src is
// percent-encoded, and makeSlug returns an encodeURI'd slug, so both are
// decoded: the slug names the file, and is escaped again when building URLs.
function filenameFromSrc(originalSrc) {
  if (!originalSrc) return null;

  try {
    const pathname = Url.parse(originalSrc).pathname || "";
    const filename = safeDecode(basename(pathname));
    if (!filename) return null;

    const ext = extname(filename);
    const baseName = ext ? filename.slice(0, -ext.length) : filename;
    const slug = safeDecode(removeDiacritics(makeSlug(baseName)));

    // Never let separators, control characters or replacement characters
    // (from a sequence cut off mid-character) into a file name
    // eslint-disable-next-line no-control-regex
    return slug.replace(/[/\\\u0000-\u001f�]/g, "");
  } catch (e) {
    debug("Failed to extract filename from originalSrc:", e);
    return null;
  }
}

// At most 50 characters, and at most 150 once URL-escaped (e.g. 16 Chinese
// characters), cut between code points
function truncateSlug(slug) {
  const chars = Array.from(slug).slice(0, 50);

  while (encodeURIComponent(chars.join("")).length > 150) chars.pop();

  return chars.join("");
}

// options.thumbnail: the image is the post's first thumbnail candidate, so its
// thumbnails are made by the same sandbox job as the resize, and stored where
// build/thumbnail looks for them (build/thumbnail/seed.js), instead of by a job
// of their own afterwards.
module.exports = function (blogID, originalSrc, options) {
  const withThumbnails = !!(options && options.thumbnail);

  // helper/transformer calls this with a path and waits for the promise
  return async function optimizeImage(path) {
    // Extnames can sometimes be uppercase, we want to ensure that
    // this will work on case-sensitive file systems so we lowercase it...
    const extension = extname(path).toLowerCase();

    // Extract original filename from originalSrc if available
    const originalFilename = filenameFromSrc(originalSrc);

    // Build the final filename: UUID as directory, original filename as file
    const uuidPart = uuid();
    let name;
    let relativePath;

    if (originalFilename && originalFilename.length > 0) {
      // Format: {uuid}/{slugified-original-filename}.{ext}
      // Limit the original filename part to avoid overly long filenames,
      // and keep it short once escaped too: helper/transformer refuses
      // paths over 300 characters, which would lose the post's thumbnail
      const slugPart = truncateSlug(originalFilename);
      name = slugPart + extension;
      relativePath = uuidPart + "/" + name;
    } else {
      // Fallback to UUID-only if we couldn't extract original filename
      name = uuidPart + extension;
      relativePath = name;
    }

    const assetPath = cache_folder_name + "/" + relativePath;

    // The image is copied here, resized in place, and then committed.
    const finalPath = assets.path(blogID, assetPath);

    // The file is named after the decoded slug, so its name can contain
    // characters which need escaping in a URL (assets.url takes names as given)
    const src = assets.url(
      blogID,
      originalFilename
        ? cache_folder_name + "/" + uuidPart + "/" + encodeURIComponent(name)
        : assetPath
    );

    try {
      if (EXTENSION_WHITELIST.indexOf(extension) === -1)
        throw new Error("Image does not have an extension we can cache.");

      // Ensure the directory exists (in case we're using UUID as a subdirectory)
      let finalDir = assets.path(blogID, cache_folder_name);
      if (originalFilename && originalFilename.length > 0) {
        finalDir = join(finalDir, uuidPart);
      }

      debug("Ensuring directory exists:", finalDir);
      await fs.ensureDir(finalDir);

      debug("Copying", path, "to", finalPath);
      await fs.copy(path, finalPath);

      debug("Resizing", finalPath);
      let info, made;

      if (withThumbnails) {
        made = await resize(finalPath, Thumbnails.args(finalPath));
        info = made.info;
      } else {
        info = await resize(finalPath);
      }

      if (!info.width || !info.height) throw new Error("No width or height");

      debug("Minifying", finalPath);

      info.src = src;

      await assets.commit(blogID, assetPath);

      // A failure here leaves the thumbnails to build/thumbnail, as before
      if (made && made.thumbnail) {
        try {
          await Thumbnails.seed(blogID, made.hash, finalPath, made.thumbnail);
        } catch (err) {
          debug("Could not store thumbnails:", err);
        }
      }

      return info;
    } catch (err) {
      // Wrap the work to clean up file if we encounter an error in this module
      // When transformer creates and cleans up a tmp file for us, can remove this.
      try {
        await assets.remove(blogID, assetPath);
      } catch (removeErr) {}

      throw err;
    }
  };
};
module.exports.filenameFromSrc = filenameFromSrc;
module.exports.truncateSlug = truncateSlug;
