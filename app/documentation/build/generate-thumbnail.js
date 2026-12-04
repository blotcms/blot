const config = require("config");
const sharp = require("sharp");
const hashFile = require("helper/hashFile");
const { extname, join } = require("path");
const fs = require("fs-extra");
const hashString = require("helper/hash");
const TMP_DIRECTORY = config.tmp_directory;

// The template screenshots' AVIF copies: quality 60 keeps the screenshots'
// small text as crisp as the WebP copies (quality 80) at about two thirds
// of their size; 50 began to blur it. sharp's default chroma subsampling
// for AVIF is 4:4:4, which keeps coloured text and thin lines sharp too.
// Effort 2 encodes about four and a half times faster than 4 for files 4%
// larger: at 4, a build with no cache spent a minute on these, longer than
// the specs wait for the documentation to build.
const AVIF = { quality: 60, effort: 2 };

module.exports = async function generateThumbnail(
  from,
  to,
  { width = 320 } = {}
) {
  if (from.includes(".mobile.")) return;

  const extension = extname(to);
  const options = { width, ...(extension === ".avif" ? AVIF : {}) };
  const hash = await hashFile(from);
  const optionsHash = hashString(
    Object.entries(options)
      .map(([key, value]) => `${key}-${value}`)
      .join("-")
  );
  const cachedFilePath = join(
    TMP_DIRECTORY,
    `documentation-thumbs/${hash}-${optionsHash}${extension}`
  );

  try {
    await fs.copy(cachedFilePath, to);
    return;
  } catch (e) {
    // do nothing
  }

  try {
    let image = sharp(from).resize({ width });
    if (extension === ".avif") image = image.avif(AVIF);
    await image.toFile(to);

    await fs.copy(to, cachedFilePath);
  } catch (e) {}
};
