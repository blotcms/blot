// A card's preview image and icon come from URLs on a remote page, so they are
// fetched and decoded in the sandbox: the fetch job's kind "image" re-encodes
// what the server sent (a JPEG, PNG, GIF or WebP, never SVG), and the resize
// job shrinks it. The result is stored in the blog's assets and linked from
// the CDN, so readers' browsers never load the remote URL itself.
const crypto = require("crypto");
const sandbox = require("sandbox");
const sandboxFetch = require("sandbox/fetch");
const assets = require("storage/assets");
const clfdate = require("helper/clfdate");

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

// Resolves with { path, width, height } for the stored image, or null if it
// couldn't be fetched, decoded or stored
async function storeImage(blogID, remote, max) {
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

    const { meta, outputs } = await sandbox.run(
      "resize",
      { max },
      fetched.data
    );
    if (!EXTENSIONS[meta.format] || !outputs[0] || !outputs[0].length)
      return null;

    const path = pathFor(remote, max, meta.format, outputs[0]);
    await assets.write(blogID, path, outputs[0]);
    return { path, width: meta.width, height: meta.height };
  } catch (err) {
    console.log(
      clfdate(),
      "[linkCards] image failed",
      "blog=" + blogID,
      "max=" + max,
      err.message
    );
    return null;
  }
}

// Whether a stored image is still in the bucket. If S3 can't say, it is made
// again: at worst that replaces the file with the same image.
async function stillStored(blogID, image) {
  if (!image || !image.path) return false;
  try {
    return await assets.existsRecently(blogID, image.path);
  } catch (err) {
    return false;
  }
}

module.exports = { storeImage, stillStored, pathFor };
