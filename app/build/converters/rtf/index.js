const folder = require("../../../storage/folder");
const ensure = require("../../../helper/ensure");
const time = require("../../../helper/time");
const extname = require("path").extname;
const Metadata = require("../../metadata");
const cheerio = require("cheerio");
const extend = require("../../../helper/extend");
const convert = require("./convert");
const folderStat = require("../folderStat");

function is(path) {
  return [".rtf"].indexOf(extname(path).toLowerCase()) > -1;
}

async function read(blog, path) {
  ensure(blog, "object").and(path, "string");

  time("stat");

  let stat;

  try {
    stat = await folderStat(blog.id, path);
  } finally {
    time.end("stat");
  }

  time("readFile");

  let buffer;

  try {
    buffer = await folder.read(blog.id, path);
  } finally {
    time.end("readFile");
  }

  const text = buffer.toString("utf-8");

  let html = await convert(blog, text, path);
  const metadata = {};
  const $ = cheerio.load(html, { decodeEntities: false }, false);

  $("p").each(function (i) {
    if (i === 0 && $(this).prev().length) {
      return false;
    }

    const text = $(this).text();

    if (text.indexOf(":") === -1) return false;

    const key = text.slice(0, text.indexOf(":"));

    // Key has space
    if (/\s/.test(key.trim())) return false;

    const parsed = Metadata(text);

    if (parsed.html === text) return false;

    extend(metadata).and(parsed.metadata);

    if (parsed.html) {
      $(this).html(parsed.html.trim());
    } else {
      $(this).remove();
    }
  });

  html = $.html().trim();

  let metadataString = "<!--";

  for (const i in metadata) metadataString += "\n" + i + ": " + metadata[i];

  if (metadataString !== "<!--") {
    metadataString += "\n-->\n";
    html = metadataString + html;
  }

  return [html, stat];
}

// Called back with (err, html, stat); without a callback it resolves to
// [html, stat]
module.exports = { read: read, is: is, id: "rtf" };
