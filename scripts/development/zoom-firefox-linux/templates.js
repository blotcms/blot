/* global window, document, getComputedStyle */
// Loads each page, records layout boxes, injects the Zoomer plugin's CSS (before
// the template's styles, as the plugin does) and script, zooms the first photo
// and measures it. Writes templates.json and prints a summary.
const fs = require("fs");
const path = require("path");
const puppeteer = require(process.env.PUPPETEER || "puppeteer-core");

const OUT = path.resolve(process.argv[2] || "zoom-templates");
const ZOOM_JS = fs
  .readFileSync(process.env.ZOOM_JS, "utf8")
  .replace(/^\/\/# sourceMappingURL=.*$/m, "");
const ZOOM_CSS = fs.readFileSync(process.env.ZOOM_CSS, "utf8");
const WIDTHS = (process.env.WIDTHS || "1024,1280,2560,3440")
  .split(",")
  .map(Number);
const SITE = (process.env.SITE_TEMPLATES || "").split(",").filter(Boolean);
const LAYOUTS = ["left", "right", "top", "sleft", "sright", "stop"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const host = (t, mine) =>
  `https://preview-of-${mine ? "my-" : ""}${t}-on-gittest.blot.im`;

const pages = [];
for (const l of process.env.SKIP_LAYOUTS ? [] : LAYOUTS)
  for (const v of ["old", "new"])
    pages.push({
      group: "layout",
      layout: l,
      ver: v,
      url: host(`zl-${v}-${l}`, true) + "/layout-test",
    });
for (const t of SITE)
  pages.push({
    group: "site",
    template: t,
    url: host(t, false) + "/zoom-test",
    ownZoom: t === "album",
  });

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const opts = {
    browser: "firefox",
    executablePath: process.env.FIREFOX_BIN,
    headless: process.env.HEADLESS === "1",
  };
  if (!opts.headless) opts.args = ["--width=3500", "--height=1100"];
  const browser = await puppeteer.launch(opts);
  const page = await browser.newPage();
  const rows = [];
  for (const p of pages) {
    for (const width of WIDTHS) {
      const row = { ...p, width };
      delete row.url;
      try {
        await page.setViewport({ width, height: 1000 });
        await page.goto(p.url + "?t=" + Date.now(), {
          waitUntil: "load",
          timeout: 60000,
        });
        await sleep(600);
        row.layoutBoxes = await page.evaluate(() => {
          const box = (sel) => {
            const e = document.querySelector(sel);
            if (!e) return null;
            const r = e.getBoundingClientRect();
            return [
              Math.round(r.left),
              Math.round(r.top + window.scrollY),
              Math.round(r.width),
              Math.round(r.height),
            ].join(",");
          };
          return {
            sidebar: box(".sidebar"),
            content: box(".content-column"),
            note: box(".right.margin"),
            photo: box('img[data-action="zoom"]'),
            scrollWidth: document.documentElement.scrollWidth,
            bodyPosition: getComputedStyle(document.body).position,
          };
        });
        if (!p.ownZoom)
          await page.evaluate(
            (css, js) => {
              const style = document.createElement("style");
              style.textContent = css;
              document.head.insertBefore(style, document.head.firstChild);
              const s = document.createElement("script");
              s.textContent = js;
              document.body.appendChild(s);
            },
            ZOOM_CSS,
            ZOOM_JS
          );
        const img = await page
          .evaluateHandle(
            () =>
              [...document.querySelectorAll('img[data-action="zoom"]')].find(
                (i) => {
                  const r = i.getBoundingClientRect();
                  const cs = getComputedStyle(i);
                  return (
                    r.width > 50 &&
                    cs.visibility !== "hidden" &&
                    cs.display !== "none"
                  );
                }
              ) || null
          )
          .then((h) => h.asElement());
        if (!img) throw new Error("no zoomable photo");
        await img.evaluate((e) => e.scrollIntoView({ block: "center" }));
        await sleep(400);
        await img.click();
        // Wait for the zoom to settle: the script waits for the full image to
        // load, then animates for 300ms. Stop when its size holds still.
        let last = "";
        for (let i = 0; i < 40; i++) {
          await sleep(250);
          const size = await page.evaluate(() => {
            const z = document.querySelector(".zoom-img");
            if (!z || !document.body.classList.contains("zoom-overlay-open"))
              return "";
            const r = z.getBoundingClientRect();
            return Math.round(r.width) + "x" + Math.round(r.left);
          });
          if (size && size === last) break;
          last = size;
        }
        row.zoom = await page.evaluate(() => {
          const wrap = document.querySelector(".zoom-img-wrap");
          const z = document.querySelector(".zoom-img");
          if (!wrap || !z) return { open: false };
          const clone = [
            ...document.querySelectorAll('img[data-action="zoom"]'),
          ].find((x) => x.style.visibility === "hidden");
          const zr = z.getBoundingClientRect();
          const wt = wrap.style.transform,
            it = z.style.transform;
          wrap.style.transition = z.style.transition = "none";
          wrap.style.transform = z.style.transform = "none";
          const home = z.getBoundingClientRect(),
            cr = clone ? clone.getBoundingClientRect() : home;
          wrap.style.transform = wt;
          z.style.transform = it;
          return {
            open: document.body.classList.contains("zoom-overlay-open"),
            w: Math.round(zr.width),
            h: Math.round(zr.height),
            centred:
              Math.abs(zr.left + zr.width / 2 - window.innerWidth / 2) < 2,
            dx: Math.round(home.left - cr.left),
            dy: Math.round(home.top - cr.top),
          };
        });
        if (width === 2560) {
          const name =
            p.group === "layout"
              ? `layout-${p.ver}-${p.layout}`
              : `site-${p.template}`;
          await page.screenshot({
            path: path.join(OUT, `${name}-${width}.png`),
          });
        }
      } catch (err) {
        row.error = String(err).split("\n")[0];
      }
      rows.push(row);
      process.stdout.write(".");
    }
  }
  await browser.close();
  fs.writeFileSync(
    path.join(OUT, "templates.json"),
    JSON.stringify(rows, null, 2)
  );

  const ok = (z) =>
    z && z.open && z.w > 100 && z.centred && z.dx === 0 && z.dy === 0;
  const lines = [
    "",
    "## Blog layouts, old against new",
    "",
    "| Layout | Width | Old zoom | New zoom | Layout boxes identical | Body position (new) |",
    "|---|---|---|---|---|---|",
  ];
  for (const l of process.env.SKIP_LAYOUTS ? [] : LAYOUTS)
    for (const w of WIDTHS) {
      const o = rows.find(
        (r) => r.layout === l && r.ver === "old" && r.width === w
      );
      const n = rows.find(
        (r) => r.layout === l && r.ver === "new" && r.width === w
      );
      const fmt = (r) =>
        r.error
          ? `error: ${r.error}`
          : `${ok(r.zoom) ? "ok" : "BROKEN"} ${r.zoom.w}×${r.zoom.h} d=${r.zoom.dx},${r.zoom.dy}`;
      const same =
        o.layoutBoxes &&
        n.layoutBoxes &&
        ["sidebar", "content", "note", "photo", "scrollWidth"].every(
          (k) => o.layoutBoxes[k] === n.layoutBoxes[k]
        );
      const diff = same
        ? "yes"
        : "NO " +
          ["sidebar", "content", "note", "photo", "scrollWidth"]
            .filter(
              (k) =>
                !o.layoutBoxes ||
                !n.layoutBoxes ||
                o.layoutBoxes[k] !== n.layoutBoxes[k]
            )
            .map(
              (k) =>
                `${k} ${o.layoutBoxes && o.layoutBoxes[k]} → ${n.layoutBoxes && n.layoutBoxes[k]}`
            )
            .join("; ");
      lines.push(
        `| ${l} | ${w} | ${fmt(o)} | ${fmt(n)} | ${diff} | ${n.layoutBoxes && n.layoutBoxes.bodyPosition} |`
      );
    }
  if (SITE.length) {
    lines.push(
      "",
      "## Every bundled template, master as deployed",
      "",
      "| Template | " + WIDTHS.join(" | ") + " | Body position |",
      "|---|" + WIDTHS.map(() => "---|").join("") + "---|"
    );
    for (const t of SITE) {
      const cells = WIDTHS.map((w) => {
        const r = rows.find((x) => x.template === t && x.width === w);
        return r.error
          ? `error: ${r.error}`
          : `${ok(r.zoom) ? "ok" : "BROKEN"} ${r.zoom.w}×${r.zoom.h} d=${r.zoom.dx},${r.zoom.dy}`;
      });
      const r0 = rows.find((x) => x.template === t);
      lines.push(
        `| ${t} | ${cells.join(" | ")} | ${r0.layoutBoxes ? r0.layoutBoxes.bodyPosition : "?"} |`
      );
    }
  }
  const summary = lines.join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY)
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
