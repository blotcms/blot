const fs = require("fs-extra");
const sharp = require("sharp");
const toIco = require("../../sandbox/jobs/ico");

module.exports = async function generateFavicon(sourcePath, destPath) {
  const faviconDimensions = [16, 24, 32, 64];
  const pngDimensions = [180];

  // Made already from this logo: a development build whose views changed
  // elsewhere needn't make them again
  const outputs = [
    destPath,
    ...pngDimensions.map(
      (d) => `${destPath.replace(/\.ico$/, "")}-${d}x${d}.png`
    ),
  ];
  const source = await fs.stat(sourcePath);
  const made = await Promise.all(
    outputs.map((path) => fs.stat(path).catch(() => null))
  );
  if (made.every((stat) => stat && stat.mtimeMs >= source.mtimeMs)) return;

  const metadata = await sharp(sourcePath).metadata();

  // Create buffer for each size for ICO
  const resizedBuffers = await Promise.all(
    faviconDimensions.map((dimension) =>
      sharp(sourcePath, {
        density:
          (dimension / Math.max(metadata.width, metadata.height)) *
          metadata.density,
      })
        .resize(dimension, dimension)
        .png()
        .toBuffer()
    )
  );

  // Write the ICO file
  await fs.writeFile(destPath, toIco(resizedBuffers));

  // Extract the path without .ico at the end
  const destPathWithoutICO = destPath.replace(/\.ico$/, "");

  // Generate and save PNG files
  await Promise.all(
    pngDimensions.map(async (dimension) => {
      const outputPath = `${destPathWithoutICO}-${dimension}x${dimension}.png`;

      await sharp(sourcePath, {
        density:
          (dimension / Math.max(metadata.width, metadata.height)) *
          metadata.density,
      })
        .resize(dimension, dimension)
        .toFile(outputPath);
    })
  );
};
