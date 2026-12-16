// A card's preview image and icon come from URLs on a remote page, so they are
// fetched and decoded in the sandbox: the fetch job's kind "image" re-encodes
// what the server sent (a JPEG, PNG, GIF or WebP, never SVG), and the resize
// job shrinks it. The result is stored in the blog's assets and linked from
// the CDN, so readers' browsers never load the remote URL itself.
const crypto = require("crypto");
const sandbox = require("../../../sandbox");
const sandboxFetch = require("../../../sandbox/fetch");
const assets = require("../../../storage/assets");
const clfdate = require("../../../helper/clfdate");

const { ASSET_DIRECTORY, REQUEST_TIMEOUT } = require("./constants");

const EXTENSIONS = { jpeg: "jpg", png: "png", gif: "gif", webp: "webp" };

// An image's path is made from its URL and size, then its bytes, so a later
// build finds the one an earlier build stored rather than storing another,
// and a changed image gets a new URL: the CDN caches these for a year
function pathFor(remote, max, format, data) {
  const hash = (value) =>
    crypto.createHash("sha256").update(value).digest("hex").slice(0, 16);
  return (
    ASSET_DIRECTORY +
    "/" +
    hash(max + " " + remote) +
    "-" +
    hash(data) +
    "-" +
    max +
    "." +
    EXTENSIONS[format]
  );
}

// Resolves with the stored images of remote, one for each box in maxes, as
// [{ path, width, height }] from narrowest to widest, or null if it couldn't
// be fetched, decoded or stored. The image is fetched once. A box that comes
// out no wider than the one before (the resize never enlarges) is left out,
// so a small image is stored once.
async function storeImages(blogID, remote, maxes) {
  try {
    const fetched = await sandboxFetch.one(
      {
        url: remote,
        kind: "image",
        timeoutMs: REQUEST_TIMEOUT,
        headers: { accept: "image/*" },
      },
      { label: "linkCards/image" }
    );

    const stored = [];

    for (const max of maxes) {
      const { meta, outputs } = await sandbox.run(
        "resize",
        { max },
        fetched.data
      );
      if (!EXTENSIONS[meta.format] || !outputs[0] || !outputs[0].length)
        return null;

      const previous = stored[stored.length - 1];
      if (previous && meta.width <= previous.width) continue;

      const path = pathFor(remote, max, meta.format, outputs[0]);
      await assets.write(blogID, path, outputs[0]);
      stored.push({ path, width: meta.width, height: meta.height });
    }

    return stored.length ? stored : null;
  } catch (err) {
    console.log(
      clfdate(),
      "[linkCards] image failed",
      "blog=" + blogID,
      "sizes=" + maxes.join(","),
      err.message
    );
    return null;
  }
}

// Whether every stored image is still in the bucket. If S3 can't say, they
// are made again: at worst that replaces the files with the same images.
async function stillStored(blogID, images) {
  if (!Array.isArray(images) || !images.length) return false;
  try {
    for (const image of images) {
      if (!image || !image.path) return false;
      if (!(await assets.existsRecently(blogID, image.path))) return false;
    }
    return true;
  } catch (err) {
    return false;
  }
}

module.exports = { storeImages, stillStored, pathFor };
