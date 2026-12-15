/* global window, document */
// Throwaway: zooms the first photo on each page at several window widths and
// measures the zoomed photo, to compare the customer's live blog (Blog template
// with a positioned body) with the fixed template on gittest.

const fs = require("fs");
const path = require("path");
const puppeteer = require("puppeteer-core");

const OUT = path.resolve(process.argv[2] || "zoom-wide");
const WIDTHS = [1280, 2560, 3440];
const PAGES = [
  { name: "live", url: "https://sketches.rohde.dk/" },
  {
    name: "fixed",
    url: "https://preview-of-my-zoomfix-on-gittest.blot.im/zoom-test",
  },
  { name: "demo", url: "https://code.sahil.me/zoom-vanilla.js/" },
];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({
    browser: "firefox",
    executablePath: process.env.FIREFOX_BIN,
    headless: false,
    args: ["--width=3500", "--height=1100"],
  });
  const page = await browser.newPage();
  const rows = [];

  for (const p of PAGES) {
    for (const width of WIDTHS) {
      const row = { page: p.name, width };
      try {
        await page.setViewport({ width, height: 1000 });
        // Preview pages keep an EventSource open, so networkidle never comes.
        await page.goto(
          p.url + (p.url.includes("?") ? "&" : "?") + "t=" + Date.now(),
          {
            waitUntil: "load",
            timeout: 60000,
          }
        );
        await sleep(800);
        row.innerWidth = await page.evaluate(() => window.innerWidth);
        const img = await page.$('img[data-action="zoom"]');
        await img.evaluate((e) => e.scrollIntoView({ block: "center" }));
        await sleep(400);
        await img.click();
        await sleep(1000);
        Object.assign(
          row,
          await page.evaluate(() => {
            const wrap = document.querySelector(".zoom-img-wrap");
            const zoomImg = document.querySelector(".zoom-img");
            if (!wrap || !zoomImg) return { open: false };
            const clone = [
              ...document.querySelectorAll('img[data-action="zoom"]'),
            ].find((x) => x.style.visibility === "hidden");
            const zoomed = zoomImg.getBoundingClientRect();
            const wt = wrap.style.transform;
            const it = zoomImg.style.transform;
            wrap.style.transition = zoomImg.style.transition = "none";
            wrap.style.transform = zoomImg.style.transform = "none";
            const home = zoomImg.getBoundingClientRect();
            const cr = clone.getBoundingClientRect();
            wrap.style.transform = wt;
            zoomImg.style.transform = it;
            return {
              open: document.body.classList.contains("zoom-overlay-open"),
              zoomedW: Math.round(zoomed.width),
              zoomedH: Math.round(zoomed.height),
              centred:
                Math.abs(
                  zoomed.left + zoomed.width / 2 - window.innerWidth / 2
                ) < 2,
              offsetX: Math.round(home.left - cr.left),
              offsetY: Math.round(home.top - cr.top),
            };
          })
        );
        row.screenshot = `${p.name}-${width}.png`;
        await page.screenshot({ path: path.join(OUT, row.screenshot) });
        await page.keyboard.press("Escape");
        await sleep(600);
      } catch (err) {
        row.error = String(err).split("\n")[0];
      }
      rows.push(row);
    }
  }

  const ua = await browser.userAgent();
  await browser.close();
  fs.writeFileSync(path.join(OUT, "wide.json"), JSON.stringify(rows, null, 2));

  const display = process.env.DISPLAY_SERVER === "wayland" ? "Wayland" : "X11";
  const lines = [
    `## Wide windows, ${ua} on ${display}`,
    "",
    "| Page | Width | Zoom open | Zoomed photo | Centred | Offset from photo | Error |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const r of rows)
    lines.push(
      `| ${r.page} | ${r.width} (inner ${r.innerWidth}) | ${r.open} | ${r.zoomedW}×${r.zoomedH} | ${r.centred} | ${r.offsetX}, ${r.offsetY} | ${r.error || ""} |`
    );
  const summary = lines.join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY)
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
