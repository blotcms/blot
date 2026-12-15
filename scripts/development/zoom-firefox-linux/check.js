/* global window, document */
// Throwaway check for a report that photo zoom fails in Firefox on Linux.
// Opens each page in stock Firefox with a visible window (Xvfb or a headless
// Wayland compositor), clicks photos with WebDriver input and, on X11, real
// input (xdotool), and records
// whether the zoom opens and stays open. Writes results.json and screenshots
// to the output directory given as the first argument.

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const puppeteer = require("puppeteer-core");

const OUT = path.resolve(process.argv[2] || "zoom-results");
const FIREFOX = process.env.FIREFOX_BIN;
const PAGES = [
  { name: "blog", url: "https://sketches.rohde.dk/" },
  { name: "demo", url: "https://code.sahil.me/zoom-vanilla.js/" },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const xdotool = (...args) => execFileSync("xdotool", args.map(String));

// DISPLAY_SERVER=wayland runs without X: xdotool can't reach the window, so the
// "real input" steps fall back to WebDriver mouse and wheel actions.
const WAYLAND = process.env.DISPLAY_SERVER === "wayland";
const INPUT = WAYLAND ? "webdriver" : "x11";

async function realClick(page, t) {
  if (WAYLAND) return page.mouse.click(t.x, t.y);
  xdotool("mousemove", t.screenX, t.screenY);
  await sleep(100);
  xdotool("click", 1);
}

async function realWheel(page, t) {
  if (WAYLAND) {
    await page.mouse.move(t.x, t.y);
    for (let i = 0; i < 3; i++) {
      await page.mouse.wheel({ deltaY: 100 });
      await sleep(30);
    }
    return;
  }
  xdotool("mousemove", t.screenX, t.screenY);
  xdotool("click", "--repeat", 3, "--delay", 30, 5);
}

async function zoomState(page) {
  return page.evaluate(() => {
    const wrap = document.querySelector(".zoom-img-wrap");
    const img = document.querySelector(".zoom-img");
    return {
      open: document.body.classList.contains("zoom-overlay-open"),
      wrapTransform: wrap ? wrap.style.transform : null,
      imgTransform: img ? img.style.transform : null,
      scrollY: Math.round(window.pageYOffset),
      scrollEvents: window.__scrolls.splice(0),
    };
  });
}

// Centre of the nth zoomable image, after scrolling it into view, in viewport
// and in X screen coordinates (mozInnerScreenX/Y is Firefox's viewport origin).
async function target(page, n) {
  return page.evaluate((n) => {
    const imgs = document.querySelectorAll('img[data-action="zoom"]');
    const img = imgs[n];
    if (!img) return null;
    img.scrollIntoView({ block: "center" });
    const r = img.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + Math.min(r.height / 2, 200);
    const dpr = window.devicePixelRatio;
    return {
      x,
      y,
      screenX: Math.round((window.mozInnerScreenX + x) * dpr),
      screenY: Math.round((window.mozInnerScreenY + y) * dpr),
      src: img.currentSrc || img.src,
    };
  }, n);
}

async function close(page) {
  await page.keyboard.press("Escape");
  await sleep(700);
}

async function checkPage(browser, { name, url }) {
  const result = { name, url, consoleErrors: [], pageErrors: [], steps: [] };
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  page.on("console", (msg) => {
    if (msg.type() === "error") result.consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => result.pageErrors.push(String(err)));
  await page.evaluateOnNewDocument(() => {
    window.__scrolls = [];
    window.addEventListener("scroll", () =>
      window.__scrolls.push(Math.round(window.pageYOffset))
    );
  });

  const load = async () => {
    await page.goto(url, { waitUntil: "networkidle0", timeout: 60000 });
    await page.bringToFront();
    await sleep(500);
  };

  const step = async (label, fn) => {
    try {
      const details = await fn();
      const state = await zoomState(page);
      const shot = `${name}-${result.steps.length}.png`;
      await page.screenshot({ path: path.join(OUT, shot) });
      result.steps.push({ label, ...details, ...state, screenshot: shot });
    } catch (err) {
      result.steps.push({ label, error: String(err) });
    }
  };

  await load();
  result.zoomable = await page.evaluate(
    () => document.querySelectorAll('img[data-action="zoom"]').length
  );
  result.scriptLoaded = await page.evaluate(() =>
    [...document.scripts].map((s) => s.src).filter(Boolean)
  );

  // 1. WebDriver click on the first few photos.
  for (const n of [0, 1, 2]) {
    await step(`webdriver click on photo ${n}`, async () => {
      const t = await target(page, n);
      if (!t) return { skipped: "no such photo" };
      await sleep(400);
      await zoomState(page); // clear scroll events from scrollIntoView
      await page.mouse.click(t.x, t.y);
      await sleep(800);
      return { src: t.src };
    });
    await close(page);
  }

  // 2. Real input click (xdotool on X11) on a fresh page.
  await load();
  await step(`${INPUT} click on photo 1 (fresh page)`, async () => {
    const t = await target(page, 1);
    if (!t) return { skipped: "no such photo" };
    await sleep(400);
    await zoomState(page);
    await realClick(page, t);
    await sleep(800);
    return { src: t.src, screenX: t.screenX, screenY: t.screenY };
  });
  await close(page);

  // 3. Real wheel scroll, then click while it may still be animating.
  for (const delay of [0, 100, 300, 1000]) {
    await load();
    await step(
      `${INPUT} wheel then click after ${delay}ms (fresh page)`,
      async () => {
        const t = await target(page, 1);
        if (!t) return { skipped: "no such photo" };
        await page.evaluate(() => window.scrollBy(0, -300));
        await sleep(400);
        await zoomState(page);
        await realWheel(page, t);
        await sleep(delay);
        const t2 = await target(page, 1); // re-centre so the click lands on it
        await realClick(page, t2);
        await sleep(800);
        return { src: t2.src };
      }
    );
    await close(page);
  }

  // 4. Zoom, small scroll, close; then zoom a later photo and scroll 2px.
  await load();
  await step("second zoom closes on a 2px scroll", async () => {
    const a = await target(page, 0);
    const b = await target(page, 3);
    if (!a || !b) return { skipped: "not enough photos" };
    const first = await target(page, 0);
    await page.mouse.click(first.x, first.y);
    await sleep(600);
    await page.evaluate(() => window.scrollBy(0, 2));
    await sleep(200);
    await close(page);
    const later = await target(page, 3);
    await sleep(400);
    await page.mouse.click(later.x, later.y);
    await sleep(600);
    const openBefore = (await zoomState(page)).open;
    await page.evaluate(() => window.scrollBy(0, 2));
    await sleep(300);
    return { openBeforeScroll: openBefore };
  });

  await page.close();
  return result;
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({
    browser: "firefox",
    executablePath: FIREFOX,
    headless: false,
    args: ["--width=1280", "--height=900"],
  });
  const results = {
    firefox: await browser.version(),
    userAgent: await browser.userAgent(),
    pages: [],
  };
  for (const p of PAGES) results.pages.push(await checkPage(browser, p));
  await browser.close();
  fs.writeFileSync(
    path.join(OUT, "results.json"),
    JSON.stringify(results, null, 2)
  );

  const lines = [
    `## Zoom in ${results.firefox} on Linux (${WAYLAND ? "Wayland, headless Weston" : "Xvfb, X11"})`,
    "",
  ];
  for (const p of results.pages) {
    lines.push(`### ${p.name}: ${p.url}`, "");
    lines.push(`Zoomable photos: ${p.zoomable}`);
    lines.push(`Page errors: ${p.pageErrors.join("; ") || "none"}`);
    lines.push(`Console errors: ${p.consoleErrors.join("; ") || "none"}`, "");
    lines.push("| Step | Zoom open | Scroll events after click | Notes |");
    lines.push("|---|---|---|---|");
    for (const s of p.steps) {
      const notes =
        s.error ||
        s.skipped ||
        (s.openBeforeScroll !== undefined
          ? `open before scroll: ${s.openBeforeScroll}`
          : "");
      lines.push(
        `| ${s.label} | ${s.open === undefined ? "?" : s.open} | ${(s.scrollEvents || []).length} | ${notes} |`
      );
    }
    lines.push("");
  }
  const summary = lines.join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY)
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
