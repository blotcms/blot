const screenshot = require("../helper/screenshot");
const config = require("../config");
const { dirname } = require("path");
const root = require("../helper/rootDir");
const fs = require("fs-extra");
const os = require("os");
const sharp = require("sharp");
const demoFolders = require("./demoFolders");
const IMAGE_DIRECTORY = root + "/app/views/images/examples";
// Template gallery previews use a fixed 1280x942 viewport, the 1060:780 shape
// the brochure CSS expects (aspect-ratio: 2120 / 1560); this is independent
// of entry thumbnail sizing or OG image dimensions.
const TEMPLATE_SCREENSHOT_WIDTH = 1280;
const TEMPLATE_SCREENSHOT_HEIGHT = 942;

// These previews are served by a local server we start ourselves, so there is
// nothing to be polite to: take several at once and drop the pacing that
// helper/screenshot applies when screenshotting live sites.
const CONCURRENCY = Number(process.env.BLOT_SCREENSHOT_CONCURRENCY) || 4;

// Enough for helper/screenshot to burn a page-load timeout and retry, but not
// so long that one wedged preview stalls the whole run.
const SHOT_TIMEOUT = Number(process.env.BLOT_SCREENSHOT_TIMEOUT) || 60 * 1000;

// Two captures of an unchanged page are never quite identical: text and
// image edges come out a few levels apart. Across runs of the CV template no
// channel of any pixel differed by more than 9, while changed text (a post's
// date) differed by over 100. A screenshot whose every pixel is within this
// many levels of the committed one keeps the committed file, so an unchanged
// template commits nothing, and the image build (config/docker/Dockerfile)
// doesn't re-encode its copies.
const SAME_PIXEL_TOLERANCE = 24;

const shotsFor = (template) => {
  const handle = demoFolders.forTemplate(template);
  const pages = ["/"];

  // Each page on a desktop and on a phone (helper/screenshot's mobile
  // viewport, 400 by 650). The template's own page shows the phone's under
  // the desktop's at the same scale (views/templates/template.html)
  return pages.flatMap((page, index) => {
    const url = `${config.protocol}preview-of-${template}-on-${handle}.${config.host}${page}`;
    return [
      {
        url,
        path: `${IMAGE_DIRECTORY}/${template}/${index}.png`,
        options: {
          width: TEMPLATE_SCREENSHOT_WIDTH,
          height: TEMPLATE_SCREENSHOT_HEIGHT,
        },
      },
      {
        url,
        path: `${IMAGE_DIRECTORY}/${template}/${index}.mobile.png`,
        options: { mobile: true },
      },
    ];
  });
};

// Whether two PNGs show the same picture, give or take capture noise
// (SAME_PIXEL_TOLERANCE)
const samePicture = async (a, b) => {
  const [x, y] = await Promise.all(
    [a, b].map((path) =>
      sharp(path).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    )
  );

  if (x.info.width !== y.info.width || x.info.height !== y.info.height)
    return false;

  for (let i = 0; i < x.data.length; i++) {
    if (Math.abs(x.data[i] - y.data[i]) > SAME_PIXEL_TOLERANCE) return false;
  }

  return true;
};

// Runs tasks with at most `limit` in flight. Each task's timeout only starts
// once a worker picks it up, otherwise queued tasks would spend their budget
// waiting rather than working.
const inParallel = async (items, limit, worker) => {
  let next = 0;

  const run = async () => {
    while (next < items.length) await worker(items[next++]);
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
};

// Removes the images a run didn't make: in each screenshotted template's
// directory, anything but its screenshots, and on a full run, which owns the
// whole directory, the directories of templates which no longer exist. A
// filtered run must leave the other templates' images alone.
const removeOtherImages = async (templates, shots) => {
  const kept = new Set(shots.map((shot) => shot.path));

  if (templates.length === demoFolders.list().length) {
    await fs.ensureDir(IMAGE_DIRECTORY);
    for (const name of await fs.readdir(IMAGE_DIRECTORY)) {
      if (templates.includes(name)) continue;
      console.log("Removing", `${IMAGE_DIRECTORY}/${name}`);
      await fs.remove(`${IMAGE_DIRECTORY}/${name}`);
    }
  }

  for (const template of templates) {
    const directory = `${IMAGE_DIRECTORY}/${template}`;
    if (!(await fs.pathExists(directory))) continue;
    for (const name of await fs.readdir(directory)) {
      const path = `${directory}/${name}`;
      if (kept.has(path)) continue;
      console.log("Removing", path);
      await fs.remove(path);
    }
  }
};

const main = async ({ templates } = {}) => {
  const selected = demoFolders.parse(templates);
  const shots = selected.flatMap(shotsFor);

  screenshot.configure({ concurrency: CONCURRENCY, minTime: 0 });

  console.log("Templates:", selected.join(", "));

  const scratch = await fs.mkdtemp(`${os.tmpdir()}/template-screenshots-`);
  console.log(`Taking ${shots.length} screenshots, ${CONCURRENCY} at a time`);

  const failures = [];

  await inParallel(shots, CONCURRENCY, async (shot) => {
    try {
      await Promise.race([
        takeScreenshot(shot, scratch),
        new Promise((resolve, reject) => {
          setTimeout(
            () => reject(new Error(`Timeout after ${SHOT_TIMEOUT}ms`)),
            SHOT_TIMEOUT
          );
        }),
      ]);
    } catch (error) {
      failures.push({ path: shot.path, error });
      console.error(shot.path, error);
    }
  });

  await fs.remove(scratch);

  // A failed screenshot leaves the committed one in place, and the caller
  // commits nothing (see below), so only clean up after a complete run.
  if (!failures.length) await removeOtherImages(selected, shots);

  if (failures.length) {
    console.error(
      `Failed to take ${failures.length} of ${shots.length} screenshots:`
    );
    for (const { path, error } of failures) {
      console.error("-", path, error.message || error);
    }
  } else {
    console.log(`Took all ${shots.length} screenshots`);
  }

  return { shots, failures };
};

// Captures into the scratch directory, then replaces the committed
// screenshot only if the picture changed (samePicture)
const takeScreenshot = async ({ url, path, options }, scratch) => {
  const capture = `${scratch}/${path.slice(IMAGE_DIRECTORY.length + 1).replace(/\//g, "-")}`;

  console.log(`Taking screenshot of ${url} to ${path}`);
  await screenshot(url, capture, options);

  if ((await fs.pathExists(path)) && (await samePicture(path, capture))) {
    console.log(`Unchanged, keeping ${path}`);
    return;
  }

  await fs.ensureDir(dirname(path));
  await fs.move(capture, path, { overwrite: true });
};

module.exports = main;

if (require.main === module) {
  const arg = process.argv.slice(2).find((value) => !value.startsWith("--"));

  main({ templates: arg || process.env.BLOT_SCREENSHOT_TEMPLATES })
    .then(({ failures }) => {
      console.log("Done!");
      // A screenshot that failed has left the committed image in place, which
      // may be stale. Exiting non-zero is what stops the caller committing a
      // run in which some templates were screenshotted and others weren't.
      process.exit(failures.length ? 1 : 0);
    })
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
