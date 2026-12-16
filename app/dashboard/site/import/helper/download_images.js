const basename = require("path").basename;
const extname = require("path").extname;
const parse = require("url").parse;
const htmlAssets = require("./html_assets");
const fs = require("fs-extra");
const mime = require("mime-types");
const assetDirectory = require("./asset_directory");
const boundedDownload = require("./download");
const lifecycle = require("../lifecycle");

// The jail re-encodes each image (app/sandbox/jobs/fetch.js), so what is
// written is what libvips made of it and its format is known. One that isn't a
// JPEG, PNG, GIF or WebP stays a remote link.
async function download(url, prefetched) {
  const { data, format, headers } = await boundedDownload(url, {
    kind: "image",
    prefetched,
  });
  lifecycle.check();
  return {
    data,
    format,
    headers: {
      contentType: headers.get("content-type"),
      contentDisposition: headers.get("content-disposition"),
    },
  };
}

async function download_thumbnail(post, prefetched) {
  if (!post || !post.metadata || !post.metadata.thumbnail) return;

  const thumbnail = post.metadata.thumbnail;

  if (!thumbnail) return;

  let result;

  try {
    result = await download(thumbnail, prefetched);
  } catch (err) {
    if (lifecycle.current() && lifecycle.current().signal.aborted) throw err;
    return null;
  }

  if (!result.data) return null;

  const name = nameFrom(thumbnail, result.headers, result.format);
  const directory = await assetDirectory(post);

  await fs.outputFile(directory + "/" + name, result.data);

  return name;
}

async function download_images(post) {
  // The post's images (each http(s) <img src> once) are found by the sandbox's
  // parse-html job, not by Node
  const scanned = await htmlAssets.scan("images", post.html);

  // The post's images in one jail, where there are several
  const urls = [post.metadata && post.metadata.thumbnail].concat(scanned.urls);

  const prefetched = await boundedDownload.prefetch(urls.filter(Boolean), {
    kind: "image",
  });

  return downloadAll(post, scanned, prefetched);
}

async function downloadAll(post, scanned, prefetched) {
  const replacements = [];

  // The directory is created lazily only if a download succeeds.
  const thumbnail = await download_thumbnail(post, prefetched);

  if (thumbnail) post.metadata.thumbnail = thumbnail;

  for (const src of scanned.urls) {
    let result;

    try {
      result = await download(src, prefetched);
    } catch (err) {
      if (lifecycle.current() && lifecycle.current().signal.aborted) throw err;
      continue;
    }

    if (!result.data) continue;

    const name = nameFrom(src, result.headers, result.format);

    try {
      const directory = await assetDirectory(post);
      await fs.outputFile(directory + "/" + name, result.data);
    } catch (e) {
      continue;
    }

    replacements.push([src, name]);
  }

  // With nothing downloaded, the HTML is what the parser wrote back
  if (!replacements.length) {
    post.html = scanned.html;
    return post;
  }

  // Changes the src of each downloaded image, and the link around it
  // if that went to the same URL. From the post's own HTML, so it is
  // parsed and written once, as it was when Node did it.
  post.html = await htmlAssets.rewrite("images", post.html, replacements);
  return post;
}

module.exports = download_images;

function nameFrom(src, headers, format) {
  let name =
    filenameFromContentDisposition(headers && headers.contentDisposition) ||
    basename(parse(src).pathname) ||
    "image";

  try {
    name = decodeURIComponent(name);
  } catch (e) {
    // keep the raw name if it isn't valid percent-encoding
  }

  name = sanitizeFilename(name);

  if (name.charAt(0) !== "_") name = "_" + name;

  return ensureExtension(name, headers, format);
}

function filenameFromContentDisposition(header) {
  if (!header) return;

  // filename*=UTF-8''encoded-name.jpg
  const star = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^["']|["']$/g, ""));
    } catch (e) {
      // fall through
    }
  }

  // filename="Koa Etymology Pie Chart.jpg"
  // [^"\\] keeps the two branches apart: matching a backslash both ways
  // backtracks exponentially on a long run of them with no closing quote
  const quoted = /filename\s*=\s*"((?:\\.|[^"\\])*)"/i.exec(header);
  if (quoted) return quoted[1].replace(/\\(.)/g, "$1");

  const unquoted = /filename\s*=\s*([^;]+)/i.exec(header);
  if (unquoted) return unquoted[1].trim().replace(/^['"]|['"]$/g, "");
}

function sanitizeFilename(name) {
  return String(name)
    .replace(/[/\\?%*:|"<>]/g, "-")
    .replace(/\0/g, "")
    .trim()
    .replace(/\s+/g, "_");
}

function ensureExtension(name, headers, format) {
  if (extname(name)) return name;

  const ext =
    extensionFromContentType(headers && headers.contentType) ||
    normalizeFormat(format);

  if (ext) return name + "." + ext;

  return name;
}

function extensionFromContentType(contentType) {
  if (!contentType) return;

  const type = String(contentType).split(";")[0].trim().toLowerCase();
  const ext = mime.extension(type);

  return ext || undefined;
}

function normalizeFormat(format) {
  if (!format) return;

  format = String(format).toLowerCase();

  // sharp reports "jpeg"; prefer the common file extension
  if (format === "jpeg") return "jpg";

  return format;
}

// Exported for tests
module.exports._nameFrom = nameFrom;
module.exports._filenameFromContentDisposition = filenameFromContentDisposition;
