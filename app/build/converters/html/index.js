const folder = require("storage/folder");
const ensure = require("helper/ensure");
const extname = require("path").extname;
const cheerio = require("cheerio");
const Metadata = require("build/metadata");
const normalizeLiteralDollarMath =
  require("build/math/normalizeLiteralDollars").normalizeLiteralDollarMath;
const postSourceSize = require("build/converters/post-source-size");
const folderStat = require("build/converters/folderStat");

function is(path) {
  return [".html", ".htm"].indexOf(extname(path).toLowerCase()) > -1;
}

async function read(blog, path) {
  ensure(blog, "object").and(path, "string");

  const stat = await folderStat(blog.id, path);

  if (stat.size > postSourceSize.HTML.bytes)
    throw postSourceSize.tooLargeError(postSourceSize.HTML);

  const buffer = await folder.read(blog.id, path);
  const contents = buffer.toString("utf-8");

  // Metadata must be extracted from the source, rather than from Cheerio's
  // serialization. In particular, serialization can encode characters in
  // metadata values (such as "&"), changing both the value and its slug.
  const parsed = Metadata(contents);
  const $ = cheerio.load(parsed.html, { decodeEntities: false }, false);
  normalizeLiteralDollarMath($);

  return [$.html(), stat, { preExtractedMetadata: parsed.metadata }];
}

// Called back with (err, html, stat, extras); without a callback it resolves
// to [html, stat, extras]
module.exports = { read: read, is: is, id: "html" };
