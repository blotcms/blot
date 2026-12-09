const fs = require("fs-extra");
const sandbox = require("sandbox");
const assetDirectory = require("./asset_directory");
const lifecycle = require("../lifecycle");

// Images a source took from an export's archive, not from a URL. An entry may
// carry
//
//   images: [{ name, data, alt }]
//
// where data is the file's bytes exactly as the archive had them, which are
// hostile, and name is a hint for the file's name (only its letters, digits,
// "-" and "_" are used). alt, if given, is the image's description. Each image
// is decoded and encoded again in the sandbox (the "resize" job, which also applies its rotation and drops its
// EXIF, as fetched images are), and only what comes out is written, into the
// entry's asset directory. A JPEG, PNG, GIF or WebP stays; anything else, or
// an image the sandbox refuses, is left out. The images are put at the top of
// the entry's HTML, in order, and the entry's `images` is dropped. An entry
// without `images` is returned as it was.

const MAX_DIMENSION = 3000;
const EXTENSIONS = { jpeg: "jpg", png: "png", gif: "gif", webp: "webp" };

function stem(name) {
  const base = String(name || "")
    .replace(/\.[^.]*$/, "")
    .replace(/[^A-Za-z0-9_-]/g, "")
    .slice(0, 80)
    .replace(/^_+/, "");
  return "_" + (base || "image");
}

async function reencode(data) {
  const { meta, outputs } = await sandbox.run(
    "resize",
    { max: MAX_DIMENSION },
    data
  );
  const extension = EXTENSIONS[meta && meta.format];
  if (!extension || !outputs[0] || !outputs[0].length) return null;
  return { data: outputs[0], extension };
}

module.exports = async function localImages(entry) {
  const images = entry.images;
  if (!Array.isArray(images) || !images.length) return entry;
  delete entry.images;

  const used = new Set();
  const tags = [];

  for (const image of images) {
    lifecycle.check();
    let result;
    try {
      result = await reencode(image.data);
    } catch (error) {
      const current = lifecycle.current();
      if (current && current.signal.aborted) throw error;
      continue;
    }
    if (!result) continue;

    let name = stem(image.name) + "." + result.extension;
    for (let n = 2; used.has(name); n++)
      name = stem(image.name) + "-" + n + "." + result.extension;
    used.add(name);

    const directory = await assetDirectory(entry);
    await fs.outputFile(directory + "/" + name, result.data);
    const alt =
      typeof image.alt === "string" && image.alt
        ? ` alt="${image.alt.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}"`
        : "";
    tags.push(`<p><img src="${name}"${alt}></p>`);
  }

  entry.html = tags.join("\n") + (entry.html ? "\n" + entry.html : "");
  return entry;
};
