const fs = require("fs-extra");
const time = require("../../../helper/time");
const pandoc = require("../pandoc");
const assets = require("../../../storage/assets");
const hash = require("../../../helper/hash");
const debug = require("debug")("blot:converters:rtf");
const cheerio = require("cheerio");
const normalizeLiteralDollarMath =
  require("../../math/normalizeLiteralDollars").normalizeLiteralDollarMath;

// path is the document's, for the asset directory its images are written to,
// as the docx converter does: an RTF holds its images itself (\pict), and
// without them written out its <img> tags would point nowhere
async function convert(blog, text, path) {
  debug("Pre-pandoc", text);
  time("pandoc");

  let output;

  try {
    output = await pandoc({ from: "rtf" }, Buffer.from(text, "utf8"));
  } finally {
    time.end("pandoc");
  }

  let result = output.html;

  const $ = cheerio.load(result, { decodeEntities: false }, false);
  normalizeLiteralDollarMath($);

  if (output.media.length && path) {
    const assetDir = "_assets/" + hash(path);

    $("img").each(function () {
      const src = $(this).attr("src") || "";

      // pandoc's path to a file it extracted becomes the file's asset URL
      if (src.indexOf(output.dir + "/") === 0)
        $(this).attr("src", "/" + assetDir + src.slice(output.dir.length));
    });

    for (let i = 0; i < output.media.length; i++) {
      await fs.outputFile(
        assets.path(blog.id, assetDir, output.media[i].name),
        output.media[i].data
      );
    }
    await assets.commit(blog.id, assetDir);
  }

  result = $.html();

  debug("Final:", result);
  return result;
}

module.exports = convert;
