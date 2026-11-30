const sharp = require("sharp");
const fs = require("fs-extra");

// The featured sites' avatars (views/images/featured, made by
// documentation/featured/build.js) are 96px JPEGs at quality 100, about 8 KB
// each. The pages show them as WebP: for each, the lowest of these qualities
// whose copy is as good as the JPEG to the eye (SSIM at least MIN_SSIM),
// about a third of the bytes.
const QUALITIES = [80, 85, 90, 95, 100];
const MIN_SSIM = 0.99;

module.exports = async function featuredAvatar(from, to) {
  const { width, height } = await sharp(from).metadata();
  const reference = await sharp(from).removeAlpha().raw().toBuffer();

  let output;

  for (const quality of QUALITIES) {
    output = await sharp(from).webp({ quality }).toBuffer();
    const decoded = await sharp(output).removeAlpha().raw().toBuffer();
    if (ssim(reference, decoded, width, height) >= MIN_SSIM) break;
  }

  await fs.outputFile(to, output);
};

// Mean structural similarity of two RGB images' luma, over 8px windows
// every 4px: 1 is identical
function ssim(a, b, width, height) {
  const C1 = (0.01 * 255) ** 2;
  const C2 = (0.03 * 255) ** 2;
  const luma = (data, i) =>
    0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];

  let total = 0;
  let windows = 0;

  for (let top = 0; top + 8 <= height; top += 4) {
    for (let left = 0; left + 8 <= width; left += 4) {
      const xa = [];
      const xb = [];
      for (let y = top; y < top + 8; y++) {
        for (let x = left; x < left + 8; x++) {
          const i = (y * width + x) * 3;
          xa.push(luma(a, i));
          xb.push(luma(b, i));
        }
      }
      const ma = xa.reduce((sum, v) => sum + v, 0) / 64;
      const mb = xb.reduce((sum, v) => sum + v, 0) / 64;
      let va = 0;
      let vb = 0;
      let cov = 0;
      for (let k = 0; k < 64; k++) {
        va += (xa[k] - ma) ** 2;
        vb += (xb[k] - mb) ** 2;
        cov += (xa[k] - ma) * (xb[k] - mb);
      }
      va /= 63;
      vb /= 63;
      cov /= 63;
      total +=
        ((2 * ma * mb + C1) * (2 * cov + C2)) /
        ((ma * ma + mb * mb + C1) * (va + vb + C2));
      windows++;
    }
  }

  return total / windows;
}
