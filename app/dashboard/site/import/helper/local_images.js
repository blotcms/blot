const fs = require("fs-extra");
const sandbox = require("../../../../sandbox");
const assetDirectory = require("./asset_directory");
const lifecycle = require("../lifecycle");

// Images a source took from an export's archive, not from a URL. An entry may
// carry
//
//   images: [{ name, data, alt, marker }]
//
// where data is the file's bytes exactly as the archive had them, which are
// hostile, and name is a hint for the file's name (only its letters, digits,
// "-" and "_" are used). alt, if given, is the image's description. Each image
// is decoded and encoded again in the sandbox (the "resize" job, which also applies its rotation and drops its
// EXIF, as fetched images are), and only what comes out is written, into the
// entry's asset directory. A JPEG, PNG, GIF or WebP stays; anything else, or
// an image the sandbox refuses, is left out. An image without a marker is put
// at the top of the entry's HTML, in order. An image with a marker (the string
// the entry's HTML or Markdown, `content`, uses to refer to it, as a quoted
// src or the target of a Markdown image) is put where it was referred to: the
// marker becomes the file's name, or, if the image is left out or its data is
// null (the archive lacks the file), the reference to it is removed. The
// entry's `images` is dropped. An entry without `images` is returned as it was.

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

function escape(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Where the entry referred to an image by marker, now its file's name (or
// nothing, when name is null)
function place(entry, marker, name) {
  const html = new RegExp(
    `<img\\b[^>]*\\ssrc=(["'])${escape(marker)}\\1[^>]*>`,
    "g"
  );
  const markdown = new RegExp(`!\\[[^\\]]*\\]\\(${escape(marker)}\\)`, "g");

  for (const key of ["html", "content"]) {
    if (typeof entry[key] !== "string") continue;
    if (name === null) {
      // A reference on a line of its own goes with that line and one blank
      // line after it, so the post's other blank lines stay as written. One
      // with writing beside it goes alone, leaving the line
      const line = new RegExp(
        `(^|\\n)[ \\t]*!\\[[^\\]]*\\]\\(${escape(marker)}\\)[ \\t]*(?=\\n|$)(?:\\n[ \\t]*(?=\\n|$))?`,
        "g"
      );
      entry[key] = entry[key]
        .replace(html, "")
        .replace(line, "")
        .replace(markdown, "");
      if (key === "content") entry[key] = entry[key].replace(/\n+$/, "");
    } else
      entry[key] = entry[key]
        .split(`"${marker}"`)
        .join(`"${name}"`)
        .split(`'${marker}'`)
        .join(`'${name}'`)
        .split(`(${marker})`)
        .join(`(${name})`);
  }
}

module.exports = async function localImages(entry) {
  const images = entry.images;
  if (!Array.isArray(images) || !images.length) return entry;
  delete entry.images;

  const used = new Set();
  const tags = [];

  for (const image of images) {
    lifecycle.check();
    let result = null;
    try {
      if (image.data) result = await reencode(image.data);
    } catch (error) {
      const current = lifecycle.current();
      if (current && current.signal.aborted) throw error;
    }
    if (!result) {
      if (image.marker) place(entry, image.marker, null);
      continue;
    }

    let name = stem(image.name) + "." + result.extension;
    for (let n = 2; used.has(name); n++)
      name = stem(image.name) + "-" + n + "." + result.extension;
    used.add(name);

    const directory = await assetDirectory(entry);
    await fs.outputFile(directory + "/" + name, result.data);
    if (image.marker) {
      place(entry, image.marker, name);
      continue;
    }
    const alt =
      typeof image.alt === "string" && image.alt
        ? ` alt="${image.alt.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}"`
        : "";
    tags.push(`<p><img src="${name}"${alt}></p>`);
  }

  if (tags.length)
    entry.html = tags.join("\n") + (entry.html ? "\n" + entry.html : "");
  return entry;
};
