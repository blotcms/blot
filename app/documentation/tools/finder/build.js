const fs = require("fs-extra");
const path = require("path");
const CleanCSS = require("clean-css");
const sharp = require("sharp");

const MIME_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

// The finder's stylesheets in css/, all of them or only those named (e.g.
// ["fonts.css"]): the docs bundle takes the fonts, which every page's
// <code> uses, and the windows' stylesheet the rest (build/css.js)
module.exports = async function (only) {
  const images = await fs.readdir(__dirname + "/images");
  const styles = await fs.readdir(__dirname + "/css");
  let css = "";

  for (const name of styles) {
    if (name.indexOf(".css") === -1) continue;
    if (only && !only.includes(name)) continue;
    css += await fs.readFile(__dirname + "/css/" + name, "utf-8");
  }

  for (const name of images) {
    if (css.indexOf(name) === -1) continue;
    const type = MIME_TYPES[path.extname(name).toLowerCase()];
    if (!type) throw new Error("No MIME type for " + name);
    // Recompressed losslessly, without the 800-byte XMP block each PNG
    // carries: the pixels are the same and the docs stylesheet, which every
    // public page loads first, is about 18 KB lighter
    const file = __dirname + "/images/" + name;
    const data =
      type === "image/png"
        ? (
            await sharp(file)
              // palette: false, or sharp may quantise to a palette
              .png({
                compressionLevel: 9,
                adaptiveFiltering: true,
                palette: false,
              })
              .toBuffer()
          ).toString("base64")
        : await fs.readFile(file, "base64");
    const datauri = "data:" + type + ";base64," + data;

    css = css.split(name).join(datauri);
  }

  css = new CleanCSS().minify(css).styles;

  return css;
};

if (require.main === module) {
  async function main() {
    const css = await module.exports();
    fs.outputFileSync(__dirname + "/build.css", css);
  }
  main();
}
