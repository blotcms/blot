const time = require("../../time");
const pandoc = require("../pandoc");
const media = require("../media");
const sha1 = require("../../../helper/transformer/hash");
const debug = require("debug")("blot:converters:rtf");
const cheerio = require("cheerio");
const normalizeLiteralDollarMath =
  require("../../math/normalizeLiteralDollars").normalizeLiteralDollarMath;

// path is the document's, for the asset directory its images are written to,
// as the docx converter does (../media.js): an RTF holds its images itself
// (\pict), and without them written out its <img> tags would point nowhere
async function convert(blog, text, path) {
  debug("Pre-pandoc", text);
  time("pandoc");

  const input = Buffer.from(text, "utf8");
  let output;

  try {
    output = await pandoc({ from: "rtf" }, input);
  } finally {
    time.end("pandoc");
  }

  let result = output.html;

  const $ = cheerio.load(result, { decodeEntities: false }, false);
  normalizeLiteralDollarMath($);

  if (path) {
    // The images of these bytes get a directory of their own
    const assetDir = media.directory(path, sha1.buffer(input));

    $("img").each(function () {
      const src = $(this).attr("src") || "";

      // pandoc's path to a file it extracted becomes the file's asset URL
      if (src.indexOf(output.dir + "/") === 0)
        $(this).attr("src", "/" + assetDir + src.slice(output.dir.length));
    });

    await media.write(blog.id, assetDir, output.media);
    await media.tidy(blog.id, path, assetDir);
  }

  result = $.html();

  debug("Final:", result);
  return result;
}

module.exports = convert;
