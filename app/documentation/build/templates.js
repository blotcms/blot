const fs = require("fs-extra");
const path = require("path");
const config = require("../../config");
const mustache = require("mustache");
const { marked } = require("marked");
const { execFileSync } = require("child_process");
const html = require("./html");
const pane = require("../../helper/pane");
const { url: cdnURL } = require("../tools/cdn-url-helper");
const {
  colorInputs,
} = require("../../dashboard/site/template/load/color-inputs");
const {
  fontInputs,
} = require("../../dashboard/site/template/load/font-inputs");
const palettesFor = require("./template-palettes");
const pageMeta = require("../page-title").comment;
const fontsFor = require("./template-fonts");

const viewsDirectory = path.join(__dirname, "../../views/templates");

const outputDirectory = path.join(config.views_directory, "templates");
const templatesSourceDirectory = path.join(__dirname, "../../templates/source");

const NAME_MAP = { cv: "CV" };

// The categories the templates index filters by (template-list.html) and
// each template's page labels it with (template.html). Every template is
// in exactly one, so its label is a single pill: the build fails on a
// template in none or in two (checkCategories, below). Wireframe, a
// starting point for building your own, is under Research, where
// developers look.
const categories = [
  {
    name: "Writing",
    slug: "writing",
    // The type page's heading and title, and its description in search
    // results (template-list.html)
    title: "Templates for writing",
    description:
      "Templates for blogs, journals, magazines and personal sites. Each one turns the text files in your folder into posts and pages.",
    templates: [
      "blog",
      "journal",
      "magazine",
      "text",
      "index",
      "notebook",
      "profile",
      "organization",
    ],
    // The files it publishes and up to five apps to write them in, under
    // its introduction (template-list.html), then a link to the rest
    files: ["markdown", "word-documents", "google-docs", "html"],
    tools: [
      ["obsidian", "Obsidian"],
      ["ia-writer", "iA Writer"],
      ["ulysses", "Ulysses"],
      ["bear", "Bear"],
      ["typora", "Typora"],
    ],
    moreTools: ["/how/tools/all-text-editors", "More text editors"],
  },
  // Art and Photography, merged; Design's templates are under All
  {
    name: "Images",
    slug: "images",
    title: "Templates for images",
    description:
      "Templates for portfolios, galleries, photo albums and zines. Put your images in your folder and each one becomes a post.",
    templates: [
      "portfolio",
      "gallery",
      "album",
      "zine",
      "studio",
      "event",
      "links",
    ],
    files: ["images", "markdown"],
    tools: [
      ["lightroom", "Lightroom"],
      ["darktable", "darktable"],
      ["flickr", "Flickr"],
    ],
    moreTools: ["/how/tools/all-images", "More image tools"],
  },
  {
    name: "Research",
    slug: "research",
    title: "Templates for research",
    description:
      "Templates for documentation, field notes, linked notes and CVs, with math, citations and footnotes written in your files.",
    templates: [
      "documentation",
      "fieldnotes",
      "hypertext",
      "keynote",
      "cv",
      "wireframe",
    ],
    files: ["markdown", "org", "html", "word-documents"],
    tools: [
      ["obsidian", "Obsidian"],
      ["the-archive", "The Archive"],
      ["emacs", "Emacs"],
      ["vim", "Vim"],
      ["sublime-text", "Sublime Text"],
    ],
    moreTools: ["/how/tools/all-text-editors", "More text editors"],
  },
];

// Every template in exactly one category
const checkCategories = (templates) => {
  for (const { slug } of templates) {
    const names = categories
      .filter((category) => category.templates.includes(slug))
      .map((category) => category.name);
    if (names.length !== 1)
      throw new Error(
        `Template ${slug} is in ${names.length ? names.join(" and ") : "no category"}: each template belongs to exactly one`
      );
  }
};

const sidebarsDirectory = path.join(viewsDirectory, "sidebars");

// A category's sidebar is a standalone HTML fragment (see
// app/views/templates/sidebars/) so it can be edited without touching
// this build script. Optional per category - a slug with no matching
// file (or the unfiltered "All" page) simply gets no sidebar.
const sidebarForCategory = (slug) => {
  const sidebarPath = path.join(sidebarsDirectory, `${slug}.html`);
  if (!fs.existsSync(sidebarPath)) return null;
  return fs.readFileSync(sidebarPath, "utf8");
};

// Each file type's tile under a type's introduction (template-list.html):
// its icon exactly as its card on /how/files draws it
// (how/supported_file_grid.html, inline SVG) and its name, keyed by slug
const fileTypes = () => {
  const grid = fs.readFileSync(
    path.join(viewsDirectory, "../how/supported_file_grid.html"),
    "utf8"
  );
  const card =
    /<a href="(\/how\/files\/([a-z-]+))"><svg class="card-grid-icon"([^>]*)>([\s\S]*?)<\/svg><span class="card-grid-name">([^<]+)<\/span>/g;
  const types = {};
  for (const [, href, slug, attributes, inner, name] of grid.matchAll(card))
    types[slug] = {
      href,
      name,
      icon: `<svg${attributes}>${inner}</svg>`,
    };
  return types;
};

// Each tool's tile: its guide and its icon in views/how/tools/icons,
// whatever the icon's extension
const toolIcons = path.join(viewsDirectory, "../how/tools/icons");
const toolTile = ([slug, name]) => {
  const icon = fs
    .readdirSync(toolIcons)
    .find((file) => path.parse(file).name === slug);
  if (!icon) throw new Error(`No icon for the tool ${slug} in ${toolIcons}`);
  return { href: "/how/tools/" + slug, name, icon: "/how/tools/icons/" + icon };
};

const cdn = () => (text, render) => `{{#cdn}}${render(text)}{{/cdn}}`;

const DEFAULT_FOLDER_PREVIEW = `Pages
  About.txt
  Contact.docx
  Home.txt
  Link.webloc
  Secret.txt
Posts`;

const MAX_VISIBLE_FOLDERS_PER_LEVEL = 3;

const isDotfile = (name = "") => name.startsWith(".");

const sanitizePreviewTree = (nodes = []) => {
  const sanitizedNodes = nodes
    .filter((node) => node && !isDotfile(node.name))
    .map((node) => {
      const sanitizedNode = {
        ...node,
        children: sanitizePreviewTree(node.children || []),
      };

      return sanitizedNode;
    });

  let visibleFolderCount = 0;

  for (const node of sanitizedNodes) {
    if (node.type !== "directory") continue;

    visibleFolderCount += 1;
    if (visibleFolderCount > MAX_VISIBLE_FOLDERS_PER_LEVEL) {
      node.collapsed = true;
      node.children = [];
    }
  }

  return sanitizedNodes;
};

// The CDN's origin in pages this file builds. The build runs in the image
// build, where config.cdn.origin is cdn.localhost, so the host is left for the
// served page to fill in, like preview_host below.
const SERVED_CDN_ORIGIN = `${config.protocol}cdn.{{host}}`;

// thumbs: the CDN origin for the pictures' thumbnails (templates/demo/zip.js),
// which show as their icons, as the cards' icons view does ([img=...],
// helper/pane). Without one, pictures get the usual icon.
const formatTreeForPreview = (nodes = [], indent = "", thumbs = null) =>
  nodes
    .map((node) => {
      const collapse = node.collapsed ? "" : "";
      const thumb =
        thumbs && node.thumb ? ` | [img=${cdnURL(node.thumb, thumbs)}]` : "";
      const line = `${indent}${node.name}${collapse}${thumb}`;
      const children = (node.children || []).length
        ? `\n${formatTreeForPreview(node.children, `${indent}  `, thumbs)}`
        : "";
      return line + children;
    })
    .join("\n");

// A demo folder's size for its Download folder button, e.g. "4.2 MB",
// from the sum of its files' sizes (templates/demo/zip.js)
function formatSize(bytes) {
  if (!bytes) return undefined;
  const units = ["bytes", "KB", "MB", "GB"];
  let i = 0;
  while (bytes >= 1000 && i < units.length - 1) {
    bytes /= 1000;
    i++;
  }
  const rounded = bytes < 10 && i > 0 ? bytes.toFixed(1) : Math.round(bytes);
  return rounded + " " + units[i];
}

const loadManifest = () => {
  const manifestPath = path.join(
    config.views_directory,
    "folders",
    "manifest.json"
  );
  if (!fs.existsSync(manifestPath)) return {};
  return fs.readJsonSync(manifestPath);
};

const folderPreviewForTemplate = (
  template,
  manifest = loadManifest(),
  thumbs = null
) => {
  const treeEntry = manifest[template.demo_folder] || {};
  const previewTree = sanitizePreviewTree(
    treeEntry.displayTree || treeEntry.fullTree || []
  );

  return previewTree.length
    ? formatTreeForPreview(previewTree, "", thumbs)
    : DEFAULT_FOLDER_PREVIEW;
};

// What a template's example folder holds, for the dialog its Download
// folder button opens (template.html): how many files of each kind, its
// folders, and whether its names carry dates or tags, which the dialog
// then explains. Undefined without a tree in the manifest
const FILE_KINDS = [
  ["picture", "pictures", /\.(jpe?g|png|gif|webp|heic|avif|tiff?)$/i],
  ["text file", "text files", /\.(md|markdown|txt)$/i],
  ["Word document", "Word documents", /\.docx?$/i],
  ["HTML file", "HTML files", /\.html?$/i],
];

const folderInfoForTemplate = (template, manifest = loadManifest()) => {
  const tree = (manifest[template.demo_folder] || {}).fullTree || [];
  if (!tree.length) return undefined;

  const files = [];
  const folders = [];
  const walk = (nodes) =>
    nodes.forEach((node) => {
      if (node.type === "file") files.push(node.name);
      else {
        if (node.depth === 0) folders.push(node.name);
        walk(node.children || []);
      }
    });
  walk(tree);

  const counts = FILE_KINDS.map(([one, many, pattern]) => {
    const n = files.filter((name) => pattern.test(name)).length;
    return n ? `${n} ${n === 1 ? one : many}` : null;
  }).filter(Boolean);
  const known = files.filter((name) =>
    FILE_KINDS.some(([, , pattern]) => pattern.test(name))
  ).length;
  if (files.length > known) {
    const n = files.length - known;
    counts.push(`${n} other ${n === 1 ? "file" : "files"}`);
  }

  return {
    files: `${files.length} ${files.length === 1 ? "file" : "files"}`,
    kinds:
      counts.length > 1
        ? counts.slice(0, -1).join(", ") + " and " + counts[counts.length - 1]
        : counts[0],
    folders: !folders.length
      ? undefined
      : folders.length === 1
        ? `a folder named ${folders[0]}`
        : folders.length > 5
          ? `${folders.length} folders, among them ${folders.slice(0, 3).join(", ")} and ${folders[3]}`
          : `folders named ${folders.slice(0, -1).join(", ")} and ${folders[folders.length - 1]}`,
    dated: files.some((name) => /(^|\/)\d{4}-\d{2}-\d{2}/.test(name)),
    tagged: files.some((name) => /\[[^\]]+\]/.test(name)),
  };
};

// One "now" per build, so the folder windows' dates are as fresh as the deploy (pane PLAN.md, "Fresh dates").
const BUILD_NOW = pane.isoNow();

// The homepage card's folder window (shown on hover over the template's screenshot).
// The pictures' thumbnails wait for the hover: their src is kept in
// data-pane-src until js/template-thumbs.js sets it, so the cards cost no
// requests until someone points at one. origin: the thumbnails' CDN origin,
// SERVED_CDN_ORIGIN in a built page
const folderHTMLForTemplate = (
  template,
  manifest,
  origin = config.cdn.origin
) =>
  pane
    .folder(folderPreviewForTemplate(template, manifest, origin), {
      title: template.name,
      // The homepage shows it on hover: the folder's top level as icons
      view: "icons",
      now: BUILD_NOW,
      // The template screenshots' lighter shadow (css/home.css scales it)
      shadow: "soft",
    })
    .html.replace(/<img src="/g, '<img data-pane-src="');

const loadPartials = async () => {
  const partials = {};

  const localPartials = (await fs.readdir(viewsDirectory)).filter((file) =>
    file.endsWith(".html")
  );
  for (const file of localPartials) {
    const key = file.replace(/\.html$/, "");
    partials[key] = await fs.readFile(path.join(viewsDirectory, file), "utf8");
  }

  const breadcrumbs = path.join(
    __dirname,
    "../../views/partials/breadcrumbs.html"
  );
  if (await fs.pathExists(breadcrumbs)) {
    partials.breadcrumbs = await fs.readFile(breadcrumbs, "utf8");
  }

  // The closing block shared with the homepage, Discover and the guides
  partials["page-cta"] = await fs.readFile(
    path.join(__dirname, "../../views/partials/page-cta.html"),
    "utf8"
  );

  return partials;
};

// A font's specimen as the CDN at origin serves it
const withSpecimenOrigin = (font, origin) =>
  font.specimenURL
    ? {
        ...font,
        specimenURL: font.specimenURL.split(config.cdn.origin).join(origin),
      }
    : font;

// What a template's page needs for its colours and fonts to try, from its
// locals as the template editor reads them (dashboard/site/template/load),
// or null if it has neither. Colours are tried as whole palettes
// (template-palettes.js) and fonts from a short list (template-fonts.js),
// each shown as its specimen on the CDN of the served page. origin: the
// demo they're tried on, which blog/middleware/demo-overrides.js renders
// with them, its host left for the served page to fill in, like
// preview_host below.
const customiseFor = (template, locals) => {
  const palettes = palettesFor(
    colorInputs(locals),
    locals.syntax_highlighter && locals.syntax_highlighter.id
  );
  const fonts = fontsFor(fontInputs(locals)).map((input) => ({
    ...input,
    options: input.options.map((font) =>
      withSpecimenOrigin(font, SERVED_CDN_ORIGIN)
    ),
  }));

  if (!palettes.length && !fonts.length) return null;

  return {
    origin: `${config.protocol}preview-of-${template.slug}-on-${template.demo_folder}.{{host}}`,
    palettes,
    fonts,
  };
};

// "Latest" sorting is driven by each template's most recent commit,
// so it stays accurate without a value anyone has to remember to update.
// Production images are built without .git, so CI writes the timestamps to
// latest-commits.json (see build/latest-commits.js) before the image build.
// Without that file (local development) we ask git, once per process.
const REPO_ROOT = path.join(__dirname, "../../../");
const LATEST_COMMITS_PATH = path.join(__dirname, "../latest-commits.json");

let latestCommits;

// Each template's newest commit, from one git log of the templates' source
// rather than one per template: twenty-odd synchronous git runs took over a
// second of the first request after a restart in development
const readLatestCommits = () => {
  const latest = {};
  try {
    const output = execFileSync(
      "git",
      [
        "log",
        "--format=%x00%ct",
        "--name-only",
        "--",
        templatesSourceDirectory,
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      }
    );
    // Newest first: each commit is \0<time>, then the files it changed
    for (const commit of output.split("\0").slice(1)) {
      const [time, ...files] = commit.trim().split("\n");
      for (const file of files) {
        const match = /templates\/source\/([^/]+)\//.exec(file);
        if (match && latest[match[1]] === undefined)
          latest[match[1]] = parseInt(time, 10) * 1000;
      }
    }
  } catch (e) {
    // No .git directory or git isn't installed: "unknown", sorted last
  }
  return latest;
};

let gitLatestCommits;

const getLatestCommitTimestamp = (slug) => {
  if (!latestCommits) {
    try {
      latestCommits = fs.readJsonSync(LATEST_COMMITS_PATH);
    } catch (e) {
      latestCommits = {};
    }
  }

  if (latestCommits[slug] === undefined) {
    if (!gitLatestCommits) gitLatestCommits = readLatestCommits();
    latestCommits[slug] = gitLatestCommits[slug] || 0;
  }

  return latestCommits[slug];
};

const formatUpdatedLabel = (msAgo) => {
  if (!Number.isFinite(msAgo) || msAgo < 0) return null;

  const DAY = 24 * 60 * 60 * 1000;
  const days = Math.floor(msAgo / DAY);

  if (days < 1) return "today";
  if (days === 1) return "1 day ago";
  if (days < 30) return `${days} days ago`;

  const months = Math.floor(days / 30);
  if (months < 12) return `${months} month${months === 1 ? "" : "s"} ago`;

  const years = Math.floor(months / 12);
  return `${years} year${years === 1 ? "" : "s"} ago`;
};

const readTemplates = async () => {
  const items = (await fs.readdir(templatesSourceDirectory)).filter(
    (i) => !i.startsWith(".") && !i.endsWith(".md")
  );

  const templates = [];

  for (const slug of items) {
    const packagePath = path.join(
      templatesSourceDirectory,
      slug,
      "package.json"
    );
    if (!(await fs.pathExists(packagePath))) continue;

    const pkg = await fs.readJson(packagePath);
    const latest_commit = getLatestCommitTimestamp(slug);

    const demo_folder = (pkg.locals && pkg.locals.demo_folder) || "david";

    templates.push({
      name: NAME_MAP[slug] || slug[0].toUpperCase() + slug.slice(1),
      slug,
      demo_folder,
      customise: customiseFor({ slug, demo_folder }, pkg.locals),
      source: `https://github.com/blotcms/blot/tree/master/app/templates/source/${slug}`,
      // Estimated for now (see package.json) — there's no usage tracking
      // to derive this from yet.
      popularity: typeof pkg.popularity === "number" ? pkg.popularity : 0,
      latest_commit,
    });
  }

  const manifest = loadManifest();

  return templates
    .sort((a, b) => b.latest_commit - a.latest_commit)
    .map((template) => ({
      ...template,
      folder_preview: folderPreviewForTemplate(template, manifest),
      folder_html: folderHTMLForTemplate(template, manifest),
      // The ZIP's path on the CDN, /folders/<name>-<hash>.zip, from the
      // manifest (templates/demo/zip). None if the build skipped it.
      zip_path: (manifest[template.demo_folder] || {}).zip,
      zip_size: formatSize((manifest[template.demo_folder] || {}).size),
      folder_info: folderInfoForTemplate(template, manifest),
    }));
};

// The homepage and the template search read the list on each request, and
// rendering the 21 folder windows took a few ms of each. Outside
// development the sources only change with a deploy, which restarts the
// process, so one read serves them all; in development each call reads
// afresh, so an edit shows on the next load.
let templatesPromise = null;

const loadTemplates = async () => {
  if (config.environment === "development" || !templatesPromise) {
    templatesPromise = readTemplates();
    // A failed read isn't kept: the next call tries again
    templatesPromise.catch(() => (templatesPromise = null));
  }

  // "3 days ago" is relative to now, so it's worked out on each call
  return (await templatesPromise).map((template) => ({
    ...template,
    updated_label: formatUpdatedLabel(Date.now() - template.latest_commit),
  }));
};

// The lists: these four first, in this order, then the rest most popular
// first (they had a Latest/Popular switch, which sorted in the browser). The
// homepage's carousel (../home.js) uses the same order as /templates.
const FIRST = ["blog", "portfolio", "documentation", "magazine"];

const rank = (template) => {
  const index = FIRST.indexOf(template.slug);
  return index === -1 ? FIRST.length : index;
};

const popular = (list) =>
  [...list].sort(
    (a, b) => rank(a) - rank(b) || (b.popularity || 0) - (a.popularity || 0)
  );

// The cards in a list's first row load straight away: the first is the
// page's largest image (its LCP), and lazy loading would hold it back until
// layout. The rest wait until they're scrolled near (template-list.html).
const EAGER_CARDS = 4;

const withLoading = (list) =>
  list.map((template, i) => ({
    ...template,
    loading: i < EAGER_CARDS ? "eager" : "lazy",
  }));

// A paragraph's text as a description of at most 160 characters
const summarize = (paragraph) => {
  if (!paragraph) return undefined;
  // Its text, by cheerio rather than by stripping tags with a pattern
  const text = require("cheerio")
    .load(paragraph, null, false)
    .text()
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= 160) return text;
  const cut = text.slice(0, 159);
  return cut.slice(0, cut.lastIndexOf(" ")).replace(/[,;:.]$/, "") + "…";
};

const renderView = async (viewName, data, destination, partials) => {
  const template = await fs.readFile(
    path.join(viewsDirectory, viewName),
    "utf8"
  );
  const rendered = mustache.render(template, data, partials);
  const transformed = await html(rendered, { path: destination });
  await fs.outputFile(path.join(outputDirectory, destination), transformed);
};

const listRelativeFiles = async (root) => {
  if (!(await fs.pathExists(root))) return [];
  const files = [];
  const walk = async (dir) => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(abs);
      else if (entry.isFile()) files.push(path.relative(root, abs));
    }
  };
  await walk(root);
  return files;
};

const pruneEmptyDirectories = async (root) => {
  const entries = await fs
    .readdir(root, { withFileTypes: true })
    .catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const abs = path.join(root, entry.name);
    await pruneEmptyDirectories(abs);
    const left = await fs.readdir(abs).catch(() => null);
    if (left && left.length === 0) await fs.remove(abs);
  }
};

module.exports = async () => {
  const manifest = loadManifest();
  const partials = await loadPartials();
  // loadTemplates' folder windows are for the homepage, rendered when it's
  // served; the built pages' leave the host to the served page
  const templates = (await loadTemplates()).map((template) => ({
    ...template,
    folder_html: folderHTMLForTemplate(template, manifest, SERVED_CDN_ORIGIN),
  }));
  checkCategories(templates);

  // The generic copier in build/index.js does not publish anything under
  // templates/: the initial pass returns immediately, and the watcher only
  // calls this function. Copy every source file it does not bake (live views
  // such as search.html and fonts.html, plus partials). index.html is both
  // a source file and a baked output, so it is not copied raw — renderView
  // below replaces the previous baked page only after rendering succeeds.
  // fs.copy merges, so also delete published files that are no longer in
  // source and are not a baked output. Otherwise a removed view stays
  // reachable and the next cache save keeps it.
  const bakedOutputs = [
    "index.html",
    ...categories.map((category) =>
      path.join(`for-${category.slug}`, "index.html")
    ),
    ...templates.map((template) => path.join(template.slug, "index.html")),
  ];
  const sourceFiles = await listRelativeFiles(viewsDirectory);
  const keep = new Set([
    ...sourceFiles.filter((rel) => rel !== "index.html"),
    ...bakedOutputs,
  ]);

  await fs.ensureDir(outputDirectory);
  for (const rel of await listRelativeFiles(outputDirectory)) {
    if (!keep.has(rel)) await fs.remove(path.join(outputDirectory, rel));
  }
  await pruneEmptyDirectories(outputDirectory);

  await fs.copy(viewsDirectory, outputDirectory, {
    filter: (src) => path.relative(viewsDirectory, src) !== "index.html",
  });

  await renderView(
    "index.html",
    {
      allTemplates: withLoading(popular(templates)),
      categories,
      cdn,
    },
    "index.html",
    partials
  );

  const types = fileTypes();
  for (const category of categories) {
    await renderView(
      "index.html",
      {
        category: category.slug,
        categoryName: category.name,
        categoryFiles: category.files.map((slug) => {
          const type = types[slug];
          if (!type) throw new Error(`No file type ${slug} on /how/files`);
          return type;
        }),
        categoryTools: category.tools.map(toolTile),
        moreTools: {
          href: category.moreTools[0],
          label: category.moreTools[1],
        },
        pageMeta: pageMeta({
          title: category.title,
          description: category.description,
        }),
        categories: categories.map((c) => ({
          ...c,
          selected: c.slug === category.slug ? "selected" : "",
        })),
        allTemplates: withLoading(
          popular(templates.filter((t) => category.templates.includes(t.slug)))
        ),
        sidebar: sidebarForCategory(category.slug),
        cdn,
      },
      `for-${category.slug}/index.html`,
      partials
    );
  }

  // Each template's page links to the one before and after it in
  // /templates' order, the last back round to the first (template.html)
  const ordered = popular(templates);
  const neighbour = (template, step) => {
    const i = ordered.indexOf(template);
    const { slug, name } =
      ordered[(i + step + ordered.length) % ordered.length];
    return { slug, name };
  };

  // Up to four others in a template's category, the most popular first,
  // for Similar templates at the foot of its page (template.html)
  const similar = (template) =>
    ordered
      .filter(
        (other) =>
          other !== template &&
          categories.some(
            (c) =>
              c.templates.includes(template.slug) &&
              c.templates.includes(other.slug)
          )
      )
      .slice(0, 3)
      .map((other) => ({ ...other, loading: "lazy" }));

  for (const template of templates) {
    // The CDN is cdn.<host> (config.cdn.origin), and like preview_host the
    // host is filled in when the page is served.
    const zip = template.zip_path
      ? `${config.protocol}cdn.{{host}}${template.zip_path}`
      : undefined;
    const readmePath = path.join(
      templatesSourceDirectory,
      template.slug,
      "README"
    );

    // Because build runs on CI on Github actions, config.host is not available so we delegate to the template to replace it with the host
    // at render time.
    const templateData = {
      ...template,
      preview_host:
        template.demo_folder === template.slug
          ? `${template.demo_folder}.{{host}}`
          : `preview-of-${template.slug}-on-${template.demo_folder}.{{host}}`,
      zip,
      previous: neighbour(template, -1),
      next: neighbour(template, 1),
      similar: similar(template),
    };

    templateData.preview = `${config.protocol}${templateData.preview_host}`;

    let readme = "";
    if (await fs.pathExists(readmePath)) {
      // The built page is rendered again with Mustache when served, so a
      // README that shows template tags ({{> post}}, as Wireframe's does)
      // keeps its braces apart with an empty comment, or the page fails to
      // render. (Entities don't survive: build/html.js decodes them.)
      readme = marked
        .parse(await fs.readFile(readmePath, "utf8"))
        .replace(/{{/g, "{<!---->{")
        .replace(/}}/g, "}<!---->}");
    }

    // The README's first paragraph introduces the template above its
    // colours and fonts, followed by the note that anything else can be
    // changed (template.html). The rest of the README is for people
    // reading the template's source, and isn't shown
    const first = /^\s*<p>([\s\S]*?)<\/p>/.exec(readme);
    if (first) templateData.intro = first[1];

    // Its type, which Similar templates' heading links to (template.html)
    templateData.category = categories.find((c) =>
      c.templates.includes(template.slug)
    );

    // Its title and its description in search results: the intro's text
    templateData.pageMeta = pageMeta({
      title: `${template.name} template`,
      description: summarize(templateData.intro),
    });

    templateData.folder_preview = folderPreviewForTemplate(
      template,
      manifest,
      SERVED_CDN_ORIGIN
    );

    await renderView(
      "template.html",
      { template: templateData, cdn },
      `${template.slug}/index.html`,
      partials
    );
  }
};

module.exports.sanitizePreviewTree = sanitizePreviewTree;
module.exports.formatTreeForPreview = formatTreeForPreview;
module.exports.loadTemplates = loadTemplates;
module.exports.popular = popular;
module.exports.withLoading = withLoading;
module.exports.categories = categories;
