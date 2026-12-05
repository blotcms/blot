// Makes every template screenshot's copies (screenshot-copies.js) into the
// thumbnail cache (generate-thumbnail.js), for the image build's throwaway
// `screenshots` stage (config/docker/Dockerfile). That stage has libheif's
// aom encoder, which the image itself doesn't, and depends only on the
// screenshots, so its cache is reused until one changes. The docs build
// then finds every copy in the cache. Fails if any AVIF can't be made.
//
// node app/documentation/build/screenshots.js

const { join } = require("path");
const os = require("os");
const fs = require("fs-extra");
const screenshotCopies = require("./screenshot-copies");

const EXAMPLES = join(__dirname, "../../views/images/examples");

async function main() {
  const scratch = await fs.mkdtemp(join(os.tmpdir(), "screenshots-"));
  const slugs = (await fs.readdir(EXAMPLES)).sort();
  let made = 0;

  try {
    for (const slug of slugs) {
      const source = join(EXAMPLES, slug, "0.png");
      if (!(await fs.pathExists(source))) continue;
      await screenshotCopies(source, join(scratch, slug));
      made++;

      const mobile = join(EXAMPLES, slug, "0.mobile.png");
      if (await fs.pathExists(mobile))
        await screenshotCopies.mobile(mobile, join(scratch, slug));
    }
  } finally {
    await fs.remove(scratch);
  }

  console.log(`Made the copies of ${made} template screenshots`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
