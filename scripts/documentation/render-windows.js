// Renders the homepage's pane windows as images, so the page can ship
// pictures of them instead of their markup:
//
// - each template's folder window (documentation/build/templates.js), as
//   the /templates page shows it, for each skin in OSES, in
//   light and dark, at FOLDER_WIDTHS: app/views/images/folders/<slug>/
//   <os>-<theme>-<width>.avif. js/home-folders.js picks one on hover.
//   Only the skins in OSES; the page falls back to mac.
// - the video thumbnail's opening frame (documentation/home-video.js), at
//   POSTER_WIDTHS: app/views/images/home-video/poster-<width>.avif, shown
//   until js/home-video.js swaps the live scene in.
//
// pane's skins use the system fonts, so run it on a Mac: the mac skin is
// then exact, and the win and linux skins show the Mac's fonts. Run it
// against a local server with the current code, and commit what it writes:
//
//   node scripts/documentation/render-windows.js [origin]
//
// origin defaults to https://blot.localhost; a worktree's preview slot
// (https://b-blot.localhost) works too.
/* global document, location, requestAnimationFrame -- page.evaluate runs these in the browser */
const puppeteer = require("puppeteer");
const sharp = require("sharp");
const fs = require("fs-extra");
const { join } = require("path");

const ORIGIN = (process.argv[2] || "https://blot.localhost").replace(/\/$/, "");
const VIEWS = join(__dirname, "../../app/views");

// The window's own size (css/home.css lays it out at 600px and scales it
// down to the card), and the transparent margin around it that holds its
// whole shadow: pane's is 0 18px 40px (--sh), so it reaches about 22px
// above, 40px to the sides and 58px below. css/home.css places the
// picture to match
const WINDOW = { width: 600, height: 375 };
const MARGIN = { top: 32, side: 48, bottom: 72 };
// The folder shows about 200px wide on a desktop (js/home-folders.js's
// sizes over 1.16), a third of the 600px window: its soft shadow (pane's
// shadow: "soft") is drawn three times as large, so it is the template
// screenshots' once the picture is scaled down. It fits in MARGIN
const SHADOW_SCALE = "3";
// The picture, 696px wide with its margin, shows at about 120 to 330px
// (js/home-folders.js's sizes): these cover one, two and three pixels to
// the point
const FOLDER_WIDTHS = [348, 522, 696];
// pane's icons view has only the mac skin so far (DESIGN.md): win and
// linux show it too, so their images would be the mac ones. Add them here
// once pane builds css/win-icons.css or css/linux-icons.css
const OSES = ["mac"];
const THEMES = ["light", "dark"];

// The video thumbnail's scene is 1280 x 720, shown 234px wide on the
// homepage (80px in the documentation): one, two and three pixels to the
// point
const POSTER_WIDTHS = [240, 480, 720];

// Lossy but sharp enough for 12px text scaled down: below about 40 the
// file names smear
const AVIF = { quality: 45, effort: 9 };

const settle = (page) =>
  page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(
      [...document.images].map((img) =>
        img.complete
          ? null
          : new Promise((resolve) => {
              // A lazy one off screen would never start
              img.loading = "eager";
              img.onload = img.onerror = resolve;
              setTimeout(resolve, 5000);
            })
      )
    );
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    );
  });

async function encode(png, widths, path) {
  for (const width of widths) {
    const file = `${path}-${width}.avif`;
    await fs.outputFile(
      file,
      await sharp(png).resize({ width }).avif(AVIF).toBuffer()
    );
    console.log("wrote", file.slice(VIEWS.length));
  }
}

async function folders(browser) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });

  for (const theme of THEMES) {
    await page.emulateMediaFeatures([
      { name: "prefers-color-scheme", value: theme },
      { name: "prefers-reduced-motion", value: "reduce" },
    ]);
    for (const os of OSES) {
      await page.goto(`${ORIGIN}/templates`, { waitUntil: "networkidle0" });

      // The skin, and every folder's thumbnails, which load on hover
      // (js/template-thumbs.js)
      const slugs = await page.evaluate((os) => {
        document.documentElement.dataset.os = os;
        document.querySelectorAll("img[data-pane-src]").forEach((img) => {
          // Only a URL the build wrote, as js/template-thumbs.js checks
          let url;
          try {
            url = new URL(img.getAttribute("data-pane-src"), location.href);
          } catch (e) {
            url = null;
          }
          img.loading = "eager";
          if (
            url &&
            (url.protocol === "https:" || url.origin === location.origin)
          )
            img.src = url.href;
          img.removeAttribute("data-pane-src");
        });
        return [...document.querySelectorAll(".home-template-folder")].map(
          (folder) => folder.closest("a").getAttribute("href").split("/").pop()
        );
      }, os);
      await page.addStyleTag({
        content:
          "html, body { background: transparent !important } body > * { visibility: hidden }",
      });
      await settle(page);

      for (let i = 0; i < slugs.length; i++) {
        // The slug names a directory: a template's, never a path
        if (!/^[a-z0-9-]+$/.test(slugs[i]))
          throw new Error(`Unexpected template slug: ${slugs[i]}`);
        // One folder at a time, out of its card, at the window's own size
        // with room around it for its shadow, on nothing: css/home.css
        // scales it by the folder's width over 600px, so at 600px it isn't
        // scaled, and the rest of the page is hidden
        await page.evaluate(
          (i, { WINDOW, MARGIN, SHADOW_SCALE }) => {
            document.querySelector("[data-capture]")?.remove();
            const folders = document.querySelectorAll(".home-template-folder");
            const folder = folders[i].cloneNode(true);
            const stage = document.createElement("div");
            stage.setAttribute("data-capture", "");
            stage.style.cssText = `position:fixed;top:0;left:0;z-index:99999;padding:${MARGIN.top}px ${MARGIN.side}px ${MARGIN.bottom}px;visibility:visible`;
            folder.style.cssText = `width:${WINDOW.width}px;opacity:1;transition:none`;
            // The soft shadow at the size the picture shows, not the
            // window's own (css/home.css works it out for a live window)
            folder
              .querySelector(".pane")
              ?.style.setProperty("--pane-shadow-scale", SHADOW_SCALE);
            stage.append(folder);
            document.body.append(stage);
          },
          i,
          { WINDOW, MARGIN, SHADOW_SCALE }
        );
        await settle(page);
        const png = await (
          await page.$("[data-capture]")
        ).screenshot({ omitBackground: true });
        await encode(
          png,
          FOLDER_WIDTHS,
          join(VIEWS, "images/folders", slugs[i], `${os}-${theme}`)
        );
      }
    }
  }
  await page.close();
}

async function poster(browser) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  // The scene as it first draws: js/home-video.js leaves it still
  await page.emulateMediaFeatures([
    { name: "prefers-reduced-motion", value: "reduce" },
  ]);
  await page.goto(`${ORIGIN}/`, { waitUntil: "networkidle0" });

  // The live scene, out of its <template> and with pane's stylesheet
  // (partials/video-thumbnail.html), in its card at the scene's own size:
  // its rules in css/home.css are under .home-video. The card's grey shows
  // where the scene has nothing; its corners, play button and the poster
  // itself, and the grey around the scene, are left out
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
    const style = document.createElement("style");
    style.textContent =
      ".home-video-play, .home-video-poster { display: none !important }";
    document.head.append(style);
    card.style.cssText =
      "position:fixed;top:0;left:0;z-index:99999;margin:0;--home-video-w:1280px;--home-video-pad:0px;border-radius:0;box-shadow:none;transform:none;transition:none";
    scene.style.transform = "none";
  });
  await settle(page);
  const png = await (await page.$(".home-video")).screenshot();
  await encode(png, POSTER_WIDTHS, join(VIEWS, "images/home-video/poster"));
  await page.close();
}

(async () => {
  const browser = await puppeteer.launch({
    headless: "new",
    // The local server's certificate is the development CA's
    acceptInsecureCerts: true,
  });
  try {
    await poster(browser);
    await folders(browser);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
