const sharp = require("sharp");
const fs = require("fs-extra");
const { join } = require("path");
const { TOOLS, SPRITE_PATH, CELL } = require("../home-tools");

const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 };

// One icon fitted into its square as the <img> it replaces was (object-fit:
// contain), on a transparent ground
async function cell(file) {
  // An SVG is drawn at its own size unless told otherwise; this makes it
  // large enough to scale down to the square
  const svg = file.endsWith(".svg");
  const image = sharp(file, { density: svg ? 300 : 72 });
  const { width, height } = await image.metadata();

  return image
    .resize(CELL, CELL, {
      fit: "contain",
      background: TRANSPARENT,
      // A favicon smaller than its square is enlarged smoothly, as the
      // browser enlarged it, rather than sharpened as lanczos would
      kernel:
        !svg && Math.max(width, height) < CELL
          ? sharp.kernel.linear
          : sharp.kernel.lanczos3,
    })
    .png()
    .toBuffer();
}

// The homepage tools' icons side by side in one image (../home-tools.js).
// Near-lossless WebP: the icons are flat colour and gradients, which lossy
// encoding would smear.
module.exports =
  ({ source, destination }) =>
  async () => {
    const cells = await Promise.all(
      TOOLS.map(({ icon }) => cell(join(source, icon)))
    );

    const sprite = await sharp({
      create: {
        width: CELL * TOOLS.length,
        height: CELL,
        channels: 4,
        background: TRANSPARENT,
      },
    })
      .composite(cells.map((input, i) => ({ input, left: i * CELL, top: 0 })))
      .webp({ nearLossless: true, quality: 60, effort: 6 })
      .toBuffer();

    await fs.outputFile(join(destination, SPRITE_PATH), sprite);
  };
