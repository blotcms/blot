const { join } = require("path");
const fs = require("fs-extra");
const generateThumbnail = require("./generate-thumbnail");

// The copies of a template's screenshot (images/examples/<slug>/0.png):
// 0-<width>.webp (0-card.webp at 840) and 0-<width>.avif. The cards show at
// 90 to 430px wide and use up to 840 (index.html, templates/
// template-list.html); the template's page shows it at about half the
// window's width, up to 1600 (templates/template.html). Browsers that read
// AVIF take it, through a <picture>, and the rest the WebP.
const CARD_WIDTHS = [240, 360, 480, 640];
const PAGE_WIDTHS = [1200, 1600];
const AVIF_WIDTHS = [...CARD_WIDTHS, 840, ...PAGE_WIDTHS];

// Makes them all beside the screenshot's copy in `directory`, from the
// cache (generate-thumbnail.js) where it has them. An image that can't
// encode AVIF (libheif without its aom plugin) makes none, and the pages
// would link to copies that aren't there, so the image build
// (config/docker/Dockerfile) sets BLOT_REQUIRE_AVIF and fails without them.
// Elsewhere (the test image, which has no encoder) they are left out
async function screenshotCopies(source, directory) {
  await fs.ensureDir(directory);

  await generateThumbnail(source, join(directory, "0-card.webp"), {
    width: 840,
  });

  for (const width of [...CARD_WIDTHS, ...PAGE_WIDTHS]) {
    await generateThumbnail(source, join(directory, `0-${width}.webp`), {
      width,
    });
  }

  const missing = [];

  for (const width of AVIF_WIDTHS) {
    const to = join(directory, `0-${width}.avif`);
    await generateThumbnail(source, to, { width });
    if (!(await fs.pathExists(to))) missing.push(to);
  }

  if (missing.length && process.env.BLOT_REQUIRE_AVIF)
    throw new Error(
      "Could not make the screenshot's AVIF copies (is libheif's aom " +
        "encoder installed?): " +
        missing.join(", ")
    );
}

// The phone screenshot's copies (images/examples/<slug>/0.mobile.png, 800
// by 1300 at two pixels to the point): 0.mobile-<width>.webp and .avif.
// The template's page shows it at 400/1280ths of the desktop screenshot's
// width, about 100 to 300px (templates/template.html)
const MOBILE_WIDTHS = [240, 400, 800];

async function mobileScreenshotCopies(source, directory) {
  await fs.ensureDir(directory);

  const missing = [];

  for (const width of MOBILE_WIDTHS) {
    await generateThumbnail(source, join(directory, `0.mobile-${width}.webp`), {
      width,
    });
    const to = join(directory, `0.mobile-${width}.avif`);
    await generateThumbnail(source, to, { width });
    if (!(await fs.pathExists(to))) missing.push(to);
  }

  if (missing.length && process.env.BLOT_REQUIRE_AVIF)
    throw new Error(
      "Could not make the phone screenshot's AVIF copies: " + missing.join(", ")
    );
}

module.exports = screenshotCopies;
module.exports.mobile = mobileScreenshotCopies;
