// Renders the pictures that show when a page of the site is shared (its
// og:image, partials/head.html), 1200 x 630, into
// app/views/images/link-cards/:
//
// - <template>.jpg for each template's page: its screenshot in the
//   templates index's grey card, with the card's corners and shadow
//   (css/blot.css, .template-preview-image)
// - sync-<client>.jpg for each sync guide: the guide's own illustration
//   (partials/sync-illustration.html)
// - tool-<tool>.jpg for each tool's page: the same illustration with the
//   tool's icon in the service's place, if the icon is big enough
// - blot.jpg for every other page: the homepage's video thumbnail
//
// Run it against a local server with the current code and commit what it
// writes:
//
//   node scripts/documentation/render-link-cards.js [origin]
//
// origin defaults to https://blot.localhost; a worktree's preview slot
// (https://b-blot.localhost) works too.
/* global document, getComputedStyle -- page.evaluate runs these in the browser */
const puppeteer = require("puppeteer");
const sharp = require("sharp");
const fs = require("fs-extra");
const { join } = require("path");

const ORIGIN = (process.argv[2] || "https://blot.localhost").replace(/\/$/, "");
const VIEWS = join(__dirname, "../../app/views");
const OUTPUT = join(VIEWS, "images/link-cards");

const CARD = { width: 1200, height: 630 };
// Tools whose icon (how/tools/icons) is a placeholder rather than the app's
// logo: byword.svg is a black square
const NO_TOOL_CARD = ["byword"];
// The templates index's grey (--surface-muted-color)
const GREY = "#f4f3f1";
const JPEG = { quality: 86, mozjpeg: true, chromaSubsampling: "4:4:4" };

// The template's screenshot as the card shows it (css/blot.css,
// .template-preview-image): 1200:883 from the top, 5px corners and a soft
// shadow, here twice as large, since a shared card shows at about half its
// size
function templateCard(src) {
  return `<!doctype html><html><body style="margin:0">
<div style="width:${CARD.width}px;height:${CARD.height}px;background:${GREY};display:grid;place-items:center">
  <img src="${src}" style="height:510px;aspect-ratio:1200/883;object-fit:cover;object-position:top;border-radius:10px;box-shadow:0 8px 24px rgb(0 0 0 / 12%),0 2px 6px rgb(0 0 0 / 8%);display:block">
</div></body></html>`;
}

// The homepage's video thumbnail at its opening frame, as
// render-windows.js draws its poster: the live scene at its own 1280 x 720,
// still (reduced motion), without the play button, poster or corners, in
// the middle of the card
async function blotCard(browser) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  await page.emulateMediaFeatures([
    { name: "prefers-reduced-motion", value: "reduce" },
    { name: "prefers-color-scheme", value: "light" },
  ]);
  await page.goto(ORIGIN + "/", { waitUntil: "networkidle0" });
  await page.evaluate(async () => {
    const card = document.querySelector(".home-video");
    const scene = card.querySelector(".home-video-scene");
    const template = scene.querySelector("template");
    if (template) {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = template.dataset.stylesheet;
      await new Promise((resolve) => {
        link.onload = link.onerror = resolve;
        document.head.append(link);
      });
      scene.replaceChildren(template.content.cloneNode(true));
    }
    // As a stylesheet rather than on the elements, since js/home-video.js
    // may draw the scene again; its windows' shadows at the scene's own size
    const style = document.createElement("style");
    style.textContent = `
      .home-video-play, .home-video-poster { display: none !important }
      .home-video { position: fixed !important; top: 0 !important;
        left: 0 !important; z-index: 99999 !important; margin: 0 !important;
        --home-video-w: 1280px !important; --home-video-pad: 0px !important;
        border-radius: 0 !important; box-shadow: none !important;
        transform: none !important; transition: none !important }
      .home-video-scene { transform: none !important;
        --pane-shadow-scale: 1 !important }`;
    document.head.append(style);
  });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const png = await (await page.$(".home-video")).screenshot();
  await page.close();
  // The whole scene, with the card's grey around it as the thumbnail has
  const scene = await sharp(png)
    .resize({ width: 1080, height: 590, fit: "inside" })
    .toBuffer();
  return sharp({ create: { ...CARD, channels: 3, background: GREY } })
    .composite([{ input: scene, gravity: "center" }])
    .jpeg(JPEG)
    .toBuffer();
}

// A sync guide's illustration (partials/sync-illustration.html): the
// service's logo, the arrows and the folder, cut from the panel around them
// and drawn larger on the panel's own colour
// With icon, a tool's: its logo drawn in the service's place, so a tool's
// page shows the tool and the folder
async function syncCard(browser, client, icon) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 4 });
  await page.emulateMediaFeatures([
    { name: "prefers-reduced-motion", value: "reduce" },
    { name: "prefers-color-scheme", value: "light" },
  ]);
  await page.goto(`${ORIGIN}/how/sync/${client}`, {
    waitUntil: "networkidle0",
  });
  const element = await page.waitForSelector(".sync-illustration", {
    visible: true,
  });
  if (icon)
    await element.evaluate(async (node, src) => {
      const img = node.querySelector(".sync-illustration-client");
      img.src = src;
      await img.decode();
    }, icon);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const background = await element.evaluate(
    (node) => getComputedStyle(node).backgroundColor
  );
  const shot = await element.screenshot();
  await page.close();
  const [r, g, b] = background.match(/\d+/g).map(Number);
  const icons = await sharp(shot)
    .trim({ background: { r, g, b }, threshold: 8 })
    .resize({ width: 720, height: 300, fit: "inside" })
    .toBuffer();
  return sharp({ create: { ...CARD, channels: 3, background: { r, g, b } } })
    .composite([{ input: icons, gravity: "center" }])
    .jpeg(JPEG)
    .toBuffer();
}

async function main() {
  await fs.ensureDir(OUTPUT);
  const browser = await puppeteer.launch({
    acceptInsecureCerts: true,
    args: ["--ignore-certificate-errors"],
  });
  await fs.writeFile(join(OUTPUT, "blot.jpg"), await blotCard(browser));
  console.log("blot.jpg");

  for (const client of ["dropbox", "google-drive", "icloud", "git", "github"]) {
    const name = `sync-${client}.jpg`;
    await fs.writeFile(join(OUTPUT, name), await syncCard(browser, client));
    console.log(name);
  }

  // Each tool whose icon (how/tools/icons) is big enough to draw at the sync
  // logos' size: an SVG, or a picture at least 64px across. The rest keep
  // blot.jpg
  const icons = join(VIEWS, "how/tools/icons");
  for (const file of await fs.readdir(icons)) {
    const slug = file.replace(/\.[a-z]+$/, "");
    if (NO_TOOL_CARD.includes(slug)) {
      console.log(`tool-${slug}.jpg skipped: its icon isn't its logo`);
      await fs.remove(join(OUTPUT, `tool-${slug}.jpg`));
      continue;
    }
    if (!/\.svg$/.test(file)) {
      const { width } = await sharp(join(icons, file))
        .metadata()
        .catch(() => ({ width: 0 }));
      if (!width || width < 64) {
        console.log(`tool-${slug}.jpg skipped: its icon is ${width || "?"}px`);
        await fs.remove(join(OUTPUT, `tool-${slug}.jpg`));
        continue;
      }
    }
    const name = `tool-${slug}.jpg`;
    try {
      await fs.writeFile(
        join(OUTPUT, name),
        await syncCard(browser, "dropbox", `${ORIGIN}/how/tools/icons/${file}`)
      );
      console.log(name);
    } catch (err) {
      // An icon the browser can't draw keeps blot.jpg
      console.log(`${name} skipped: ${err.message}`);
      await fs.remove(join(OUTPUT, name));
    }
  }

  const page = await browser.newPage();
  // Each template: its screenshot in the grey card
  await page.setViewport({ ...CARD, deviceScaleFactor: 1 });
  const examples = join(VIEWS, "images/examples");
  for (const slug of await fs.readdir(examples)) {
    const screenshot = join(examples, slug, "0.png");
    if (!(await fs.pathExists(screenshot))) continue;
    const html = join(OUTPUT, ".card.html");
    await fs.writeFile(html, templateCard("file://" + screenshot));
    await page.goto("file://" + html, { waitUntil: "load" });
    const shot = await page.screenshot({ clip: { x: 0, y: 0, ...CARD } });
    await fs.remove(html);
    await fs.writeFile(
      join(OUTPUT, slug + ".jpg"),
      await sharp(shot).jpeg(JPEG).toBuffer()
    );
    console.log(slug + ".jpg");
  }

  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
