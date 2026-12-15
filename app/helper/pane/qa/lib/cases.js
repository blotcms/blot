// The case registry: one entry per reference screenshot, derived by scanning
// reference/ so new captures show up without editing anything.
//
//   id             stable, e.g. macos-dark-icons (default view: macos-dark)
//   os, theme, view, scale
//   referencePath  absolute path of the real screenshot (read-only)
//   renderedPath   where the rendering is written (rendered/<os>/<same name>)
//   imageSize      reference size in image pixels
//   logicalSize    imageSize / scale (CSS px)
//   padding        desktop around the window in the capture (CSS px)
//   windowSize     nominal window size (logicalSize - 2 * padding)
//   masks          window-relative regions excluded from comparison (CSS px)
//   regions        window-relative regions compared separately (CSS px)
//
// Masks and regions are {x|right, y|bottom, w, h}; w/h of null run to the
// window edge. Override the masks of one case in masks.json ({ "<id>": [...] }).

const fs = require("fs");
const path = require("path");

const PANE_DIR = path.join(__dirname, "..", "..");
const REFERENCE_DIR = path.join(PANE_DIR, "reference");
const RENDERED_DIR = path.join(PANE_DIR, "rendered");
const FIXTURES_DIR = path.join(__dirname, "..", "fixtures");
const OUT_DIR = path.join(__dirname, "..", "out");
const OS_LIST = ["macos", "windows", "linux"];
const PADDING = { macos: 96, windows: 80, linux: 96 };
const NAME = /^(macos|windows|linux)-(light|dark)@(\d+)x(?:-([a-z]+))?\.png$/;

function pngSize(file) {
  const fd = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(24);
    fs.readSync(fd, head, 0, 24, 0);
    return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
  } finally {
    fs.closeSync(fd);
  }
}

// Views that show a date column. Its text is time-dependent ("Today at 3:38 PM",
// "9/20/2026 3:37 PM", "Today, 15:38"), so the whole column is masked, which
// also covers every "today"-relative row. Columns are measured on the 490px
// captures; Linux columns are measured from the right edge so the wider
// -sidebar capture lines up too. Tune here or in masks.json.
function defaultMasks(os, view) {
  // The study views (screenshots/macos.sh "hero"): Atlas.html and Post.md are drawn by Finder as tiny
  // renderings of their text, which pane does not reproduce (kind "preview", like the icons view's). Grid
  // positions of the 64px icons (4 columns of 112px) and the 128px ones (3 of 176px) in the 567px window.
  if (os === "macos" && ["hero", "iconssel"].includes(view))
    return [
      { name: "preview-atlas", kind: "preview", x: 34, y: 66, w: 64, h: 64 },
      { name: "preview-post", kind: "preview", x: 370, y: 66, w: 64, h: 64 },
    ];
  if (os === "macos" && ["large", "largesel"].includes(view))
    return [
      { name: "preview-atlas", kind: "preview", x: 34, y: 66, w: 128, h: 128 },
      { name: "preview-post", kind: "preview", x: 34, y: 242, w: 128, h: 128 },
    ];
  // Safari on the macos-26 runner (26.7) loads the page (the capture's server logs every request) but
  // never paints it, so the capture's page area is blank; the window's chrome is what this case judges.
  if (os === "macos" && view === "browser")
    return [{ name: "page", kind: "artifact", x: 0, y: 52, w: null, h: null }];
  if (os === "macos" && view === "default") {
    return [
      { name: "date-column", kind: "time", x: 264, y: 84, w: 74, h: null },
    ];
  }
  // the same column; "artifact" rather than "time" because the selected row's blue band runs across the
  // mask's edges, which tests/masks.js would read as cut text (the default case checks the column's place)
  if (os === "macos" && view === "listsel") {
    return [
      { name: "date-column", kind: "artifact", x: 264, y: 84, w: 74, h: null },
    ];
  }
  // TextEdit's capture shows a text caret and a spell-check squiggle under one word. Both are runner
  // artifacts (kind "artifact": not text, so tests/masks.js skips them), not part of the look.
  if (os === "macos" && view === "text") {
    return [
      { name: "caret", kind: "artifact", x: 8, y: 32, w: 5, h: 16 },
      {
        name: "spell-check squiggle",
        kind: "artifact",
        x: 9,
        y: 53,
        w: 43,
        h: 7,
      },
    ];
  }
  if (os === "macos" && view === "code") {
    return [
      { name: "caret", kind: "artifact", x: 8, y: 32, w: 5, h: 16 },
      {
        name: "spell-check squiggle",
        kind: "artifact",
        x: 122,
        y: 78,
        w: 35,
        h: 8,
      },
    ];
  }
  if (os === "windows" && view === "default") {
    return [
      { name: "date-column", kind: "time", x: 278, y: 165, w: 136, h: 150 },
    ];
  }
  if (os === "linux" && (view === "default" || view === "sidebar")) {
    return [
      { name: "date-column", kind: "time", right: 74, y: 76, w: 126, h: 380 },
    ];
  }
  return [];
}

// Chrome is compared strictly, content (text) loosely. Heights are of the bars
// in the references; the default views have an extra column header row.
function defaultRegions(os, view) {
  if (os === "macos") {
    const top =
      view === "default" || view === "listsel"
        ? 80
        : view === "text" || view === "code"
          ? 32
          : 52; // TextEdit has no toolbar
    return [
      { name: "titlebar", kind: "chrome", x: 0, y: 0, w: null, h: top },
      { name: "content", kind: "text", x: 0, y: top, w: null, h: null },
    ];
  }
  if (os === "windows") {
    return [
      { name: "toolbars", kind: "chrome", x: 0, y: 0, w: null, h: 136 },
      { name: "content", kind: "text", x: 0, y: 136, w: null, h: 199 },
      {
        name: "statusbar",
        kind: "chrome",
        bottom: 0,
        y: 0,
        x: 0,
        w: null,
        h: 26,
      },
    ];
  }
  if (view === "browser") {
    // GNOME Web: one header bar (the frame's 5px and the 46px bar), then the page; no footer
    return [
      { name: "headerbar", kind: "chrome", x: 0, y: 0, w: null, h: 51 },
      { name: "content", kind: "text", x: 0, y: 51, w: null, h: null },
    ];
  }
  return [
    { name: "headerbar", kind: "chrome", x: 0, y: 0, w: null, h: 48 },
    { name: "content", kind: "text", x: 0, y: 48, w: null, h: 412 },
    { name: "footer", kind: "chrome", bottom: 0, x: 0, w: null, h: 56 },
  ];
}

function overrides() {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(__dirname, "..", "masks.json"), "utf8")
    );
  } catch (e) {
    return {};
  }
}

function loadCases(referenceDir = REFERENCE_DIR) {
  const custom = overrides();
  const cases = [];
  for (const os of OS_LIST) {
    const dir = path.join(referenceDir, os);
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir).filter((f) => NAME.test(f));
    // light before dark, the default view first, then alphabetical
    const key = (f) => {
      const [, , theme, , view] = NAME.exec(f);
      return `${theme === "light" ? 0 : 1}-${view ? "1" + view : "0"}`;
    };
    for (const file of files.sort((a, b) => key(a).localeCompare(key(b)))) {
      const m = NAME.exec(file);
      if (!m) continue;
      const [, , theme, scaleText, viewName] = m;
      const scale = parseInt(scaleText, 10);
      const view = viewName || "default";
      const id = `${os}-${theme}${viewName ? "-" + viewName : ""}${scale === 2 ? "" : "@" + scale + "x"}`;
      const referencePath = path.join(dir, file);
      const imageSize = pngSize(referencePath);
      const padding = PADDING[os];
      const logicalSize = {
        width: imageSize.width / scale,
        height: imageSize.height / scale,
      };
      cases.push({
        id,
        os,
        theme,
        view,
        scale,
        file,
        referencePath,
        renderedPath: path.join(RENDERED_DIR, os, file),
        imageSize,
        logicalSize,
        padding,
        windowSize: {
          width: logicalSize.width - 2 * padding,
          height: logicalSize.height - 2 * padding,
        },
        masks: custom[id] || defaultMasks(os, view),
        regions: defaultRegions(os, view),
      });
    }
  }
  return cases;
}

function getCase(id, cases = loadCases()) {
  return cases.find((c) => c.id === id) || null;
}

// A case as JSON-safe data with paths relative to the pane directory.
function describe(c) {
  return {
    id: c.id,
    os: c.os,
    theme: c.theme,
    view: c.view,
    scale: c.scale,
    reference: path.relative(PANE_DIR, c.referencePath),
    rendered: path.relative(PANE_DIR, c.renderedPath),
    imageSize: c.imageSize,
    logicalSize: c.logicalSize,
    padding: c.padding,
    windowSize: c.windowSize,
    masks: c.masks,
    regions: c.regions,
  };
}

module.exports = {
  PANE_DIR,
  REFERENCE_DIR,
  RENDERED_DIR,
  FIXTURES_DIR,
  OUT_DIR,
  OS_LIST,
  loadCases,
  getCase,
  describe,
  defaultMasks,
  defaultRegions,
};
