// When each public page's source last changed, for the sitemap's <lastmod>.
// The image is built without .git, so CI writes the dates to page-dates.json
// (build/latest-commits.js) before the image build. Without that file (in
// development) they are read from git once, when the sitemap is first asked
// for.
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const REPO_ROOT = path.join(__dirname, "../../");
const OUTPUT = path.join(__dirname, "page-dates.json");
const SOURCES = ["app/views", "app/templates/source"];

// One git log over the views and the templates' source, newest first, so the
// first date seen for a file is its latest: { "app/views/how/index.html":
// "2026-12-09", ... }. Files since deleted are left out, so an old
// about.html can't date the /about built from notes.
function fromGit() {
  const output = execFileSync(
    "git",
    ["log", "--format=%x00%cs", "--name-only", "--", ...SOURCES],
    { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }
  );
  const dates = {};
  for (const entry of output.split("\0")) {
    const [date, ...files] = entry.trim().split("\n");
    for (const file of files)
      if (file && !dates[file] && fs.existsSync(path.join(REPO_ROOT, file)))
        dates[file] = date;
  }
  return dates;
}

let dates;

function load() {
  if (dates) return dates;
  try {
    dates = JSON.parse(fs.readFileSync(OUTPUT, "utf8"));
  } catch (e) {
    try {
      dates = fromGit();
    } catch (e) {
      dates = {};
    }
  }
  return dates;
}

// The newest date among files whose path starts with prefix
function newest(prefix) {
  let latest = null;
  for (const [file, date] of Object.entries(load()))
    if (file.startsWith(prefix) && (!latest || date > latest)) latest = date;
  return latest;
}

// The view (or template) a page is rendered from, as the documentation router
// finds it, then its date; null when there is no single source file
function lastmod(page) {
  const all = load();
  const p = page.replace(/^\/+/, "");

  let match = p.match(/^templates\/([a-z0-9-]+)$/);
  if (match && match[1] !== "search") {
    const template = newest(`app/templates/source/${match[1]}/`);
    if (template) return template;
  }

  // A template type's page: its newest template. Required here, not above,
  // since build/latest-commits.js runs this file in CI with no node_modules
  match = p.match(/^templates\/for-([a-z-]+)$/);
  if (match) {
    const { categories } = require("./build/templates");
    const category = categories.find(({ slug }) => slug === match[1]);
    const dates = ((category && category.templates) || [])
      .map((slug) => newest(`app/templates/source/${slug}/`))
      .filter(Boolean)
      .sort();
    return dates.length ? dates[dates.length - 1] : null;
  }

  // The About pages are built from its notes (./about.js): /about from all
  // of them, /about/business from notes/business/, /about/source-code from
  // notes/source-code.txt
  if (p === "about") return newest("app/views/about/");
  match = p.match(/^about\/([a-z0-9-]+)$/);
  if (match) {
    const section = `app/views/about/notes/${match[1]}`;
    return newest(section + "/") || newest(section + ".");
  }

  match = p.match(/^how\/tools\/all-([a-z-]+)$/);
  if (match) return all[`app/views/how/tools/${match[1]}/index.html`] || null;

  match = p.match(/^how\/tools\/([a-z0-9-]+)$/);
  if (match) {
    const tool = Object.keys(all).find((file) =>
      new RegExp(`^app/views/how/tools/[a-z-]+/${match[1]}\\.html$`).test(file)
    );
    if (tool) return all[tool];
  }

  // Its view, and the YAML some views read their text from
  // (developers/reference.yml), whichever changed last
  const base = "app/views/" + (p || "index");
  const found = [".html", "/index.html", ".yml", "/index.yml"]
    .map((suffix) => all[base + suffix])
    .filter(Boolean)
    .sort();
  return found.length ? found[found.length - 1] : null;
}

module.exports = { lastmod, fromGit, OUTPUT };
