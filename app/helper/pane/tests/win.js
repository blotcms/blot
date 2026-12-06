// The Windows 11 skin (css/win.css): how it is wired into the build and what its markup shows.
const cheerio = require("cheerio");
const fs = require("fs");
const path = require("path");
const css = require("../lib/css");
const pane = require("../index");

const TREE =
  "Fruits\n  Apple.md\nAbout.txt\nAnimation.gif\nBlot.webloc\nDraft.md\nindex.html\nReport.docx";
const win = css.group("win");

describe("pane Windows skin", function () {
  const source = fs.readFileSync(
    path.join(__dirname, "..", "css", "win.css"),
    "utf8"
  );
  const built = css.skin("win", source);

  it("is built, so Windows visitors no longer fall back to the mac skin", function () {
    expect(css.SKINS).toContain("win");
    const { css: out } = pane.assets();
    expect(out).toContain("html[data-os=win] .pane:not([data-pin])");
    // the default (mac) skin's fallback excludes win
    expect(out).toContain(`${css.unbuilt(css.SKINS)} .pane:not([data-pin])`);
    expect(css.unbuilt(css.SKINS)).toContain("[data-os=win]");
    expect(out).not.toContain("html:not(:is([data-os=mac])) ");
  });

  it("emits its rules only through the data-os=win / data-pin=win path", function () {
    const selectors = [];
    const collect = (its) =>
      its.forEach((i) =>
        i.sel && i.sel.startsWith("@")
          ? collect(css.items(i.body))
          : i.sel && selectors.push(i.sel)
      );
    collect(css.items(built).filter((i) => i.sel));
    expect(selectors.length).toBeGreaterThan(50);
    // every selector of the skin starts with the win group (nothing leaks unrooted)
    expect(
      selectors.filter(
        (s) => !s.split(/,(?=:is\()/).every((part) => part.startsWith(win))
      ).length
    ).toBe(0);
    // and never through the mac path
    expect(built).not.toContain("data-os=mac");
    expect(built).not.toContain("data-pin=mac");
  });

  it("has light and dark tokens", function () {
    expect(built).toMatch(/\{--bg:#fff;[^}]*color-scheme:light\}/);
    expect(built).toMatch(
      /@media \(prefers-color-scheme:dark\)\{[^]*:not\(\[data-theme=light\]\)\{--bg:#191919;[^}]*color-scheme:dark\}/
    );
    expect(built).toMatch(
      /\[data-theme=dark\]\{--bg:#191919;[^}]*color-scheme:dark\}/
    );
  });

  it("uses no bitmaps and inlines every icon", function () {
    const { css: out } = pane.assets();
    expect(source).not.toMatch(/\.png|\.jpg|image\/png/);
    expect(out).not.toContain("icon:win");
    for (const f of fs.readdirSync(path.join(__dirname, "..", "icons", "win")))
      expect(f).toMatch(/\.svg$/);
  });

  it("draws every icon kind, .doc as the generic file", function () {
    for (const kind of [
      "folder",
      "text",
      "html",
      "image",
      "generic",
      "doc",
      "md",
      "link",
    ])
      expect(source).toContain(`.pane-k-${kind}`);
    expect(source).toMatch(
      /\.pane-k-doc[^{]*\{background-image:url\(icon:win\/generic\)\}/
    );
    expect(source).not.toContain("win/doc");
  });

  it('honours an os:"win" pin without warning', function () {
    spyOn(console, "warn");
    const html = pane.folder(TREE, { os: "win" }).html;
    expect(html).toContain('data-pin="win"');
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("shows the Type cell, hides the extension and puts the Type text in the win child", function () {
    expect(source).toMatch(/\.pane-t\{display:block/);
    expect(source).toContain(".pane-x{display:none}");
    expect(source).toContain(".pane [data-os=win]{display:inline}");
    const $ = cheerio.load(pane.folder(TREE).html);
    const row = (name) =>
      $(".pane-row")
        .filter((i, el) => $(el).find(".pane-label").text().startsWith(name))
        .first();
    expect(row("About").find(".pane-x").text()).toBe(".txt");
    expect(row("About").find(".pane-t").text()).toBe("Text Document");
    expect(row("Draft").find(".pane-x").length).toBe(0);
    expect(row("Draft").find(".pane-t").text()).toBe("MD File");
    expect(row("index").find(".pane-t").text()).toBe(
      "Microsoft Edge HTML Document"
    );
    expect(row("Fruits").find(".pane-t").text()).toBe("File folder");
    expect(row("Fruits").find(".pane-s [data-os=win]").text()).toBe("");
    expect(row("Report").find(".pane-k-doc").length).toBe(1);
  });

  it("sizes in KB with the win child of each size cell", function () {
    const $ = cheerio.load(
      pane.folder("a.md", {
        files: { "a.md": { bytes: 2049, modified: "2026-09-20T15:38:00" } },
        now: "2026-09-20T16:00:00",
      }).html
    );
    expect($(".pane-s [data-os=win]").text()).toBe("3 KB");
    expect($(".pane-d [data-os=win]").text()).toBe("9/20/2026 3:38 PM");
  });

  it("adds no chrome elements and no drop shadow", function () {
    const $ = cheerio.load(pane.folder(TREE).html);
    expect($(".pane-bar, .pane-head, .pane-head i").length).toBe(5);
    expect(built).not.toMatch(/box-shadow:[^;}]*(rgba|#)/);
    expect(source).not.toContain("box-shadow");
  });

  it("copes with narrow windows, forced colours and keyboard scrolling", function () {
    expect(source).toContain("@container (max-width:439px)");
    expect(source).toContain("@media (forced-colors:active)");
    expect(pane.folder(TREE, { height: "300px" }).html).toContain(
      'tabindex="0"'
    );
  });
});

// The status bar counts the window's top-level rows with a CSS counter (needs Chrome).
let chrome = true;
try {
  require("puppeteer");
  require("sharp");
} catch (e) {
  chrome = false;
}

(chrome ? describe : xdescribe)("pane Windows status bar", function () {
  const sharp = require("sharp");
  let browser;
  const timeout = 60000;
  beforeAll(async () => {
    browser = await require("../qa/lib/render").launch();
  }, timeout);
  afterAll(async () => browser && (await browser.close()), timeout);

  // getComputedStyle(...).content is the unresolved counter() expression and digits are
  // equally wide, so compare pixels: force each candidate text into the status bar and see
  // which one the window already looks like. (Not "is it identical": one text run vs two
  // antialiases the first glyph differently on some platforms; a wrong digit differs far more.)
  const CANDIDATES = [
    "0 items",
    "1 item",
    "1 items",
    "2 items",
    "3 items",
    "4 items",
    "5 items",
    "13 items",
  ];
  const said = async (tree) => {
    const shoot = async (extra) => {
      const page = await browser.newPage();
      try {
        const { css: sheet } = pane.assets();
        await page.setViewport({ width: 700, height: 500 });
        await page.setContent(
          `<html data-os="win"><style>${sheet}${extra}</style><body style="margin:10px">${pane.folder(tree, { title: "Docs" }).html}</body></html>`
        );
        await page.evaluate("document.fonts.ready");
        return await sharp(await (await page.$(".pane")).screenshot())
          .raw()
          .toBuffer();
      } finally {
        await page.close();
      }
    };
    const counted = await shoot("");
    const scores = [];
    for (const text of CANDIDATES) {
      const forced = await shoot(
        `.pane .pane-tree::after{content:"${text}" !important}`
      );
      let diff = 0;
      for (let i = 0; i < counted.length; i++)
        if (counted[i] !== forced[i]) diff++;
      scores.push([text, diff]);
    }
    return scores.sort((x, y) => x[1] - y[1])[0][0];
  };

  for (let n = 0; n < 30; n++) {
  it(
    `says how many items the window holds, not a constant ${n}`,
    async function () {
      expect(await said("a.md\nb.md\nc.md")).toBe("3 items");
      expect(await said("a.md\nb.md\nc.md\nd.md\ne.md")).toBe("5 items");
    },
    timeout
  );

  it(
    `counts the top-level rows only, and uses the singular for one ${n}`,
    async function () {
      expect(await said("Fruits\n  a.md\n  b.md\nAbout.txt")).toBe("2 items");
      expect(await said("Fruits\n  a.md\n  b.md")).toBe("1 item");
      expect(await said("Only.md")).toBe("1 item");
    },
    timeout
  );

  }

  it("has a scrollbar fallback for browsers without ::-webkit-scrollbar", function () {
    expect(pane.assets().css).toContain(
      "@supports not selector(::-webkit-scrollbar)"
    );
  });
});
