var Express = require("express");
var notes = new Express.Router();
const { marked } = require("marked");
const fs = require("fs-extra");
const rootDir = require("helper/rootDir");

const NOTES_DIRECTORY = rootDir + "/app/views/about/notes";
let buildTOC = require("./tools/toc");
const aboutWork = require("./tools/about-work");
const typeset = require("./tools/typeset");
const cheerio = require("cheerio");

let TOC = buildTOC(NOTES_DIRECTORY);

// Who has worked on Blot's code, in order, for the About index's "Who wrote
// the code?" (partials/about-people.html). Updated by hand as pull requests
// merge; bots are left out. Each picture is their GitHub avatar unless
// LOCAL_AVATARS has one of our own, in views/images/about, served from the
// CDN
const LOCAL_AVATARS = {
  davidmerfield: "/images/about/davidmerfield.jpg",
};

const CONTRIBUTORS = [
  ["David", "davidmerfield", 747928],
  ["Rakhim", "freetonik", 2665931],
  ["Paul", "Pinjasaur", 6335792],
  ["Luke", "worm-emoji", 1691179],
  ["Stefan", "stefan-yas", 52251483],
  ["Aurnik", "aurnik", 3023219],
  ["Roy", "aupiff", 804266],
  ["Nick", "nicktoumpelis", 72731],
].map(([name, login, id]) => ({
  name,
  login,
  url: `https://github.com/${login}`,
  avatar: `https://avatars.githubusercontent.com/u/${id}?v=4&s=96`,
  localAvatar: LOCAL_AVATARS[login],
}));

const chokidar = require("chokidar");
const config = require("config");

if (config.environment === "development")
  chokidar
    // ignoreInitial: TOC is already built; otherwise chokidar's add event
    // for each note rebuilt it once per file at startup
    .watch(NOTES_DIRECTORY, { cwd: NOTES_DIRECTORY, ignoreInitial: true })
    .on("all", () => (TOC = buildTOC(NOTES_DIRECTORY)));

notes.use(function (req, res, next) {
  res.locals.base = "/about";
  res.locals.selected = { about: "selected" };
  next();
});

// Section and article names map to files in NOTES_DIRECTORY, so they
// may not contain dots or slashes (Express decodes %2F in params)
const SAFE_NAME = /^[\w -]+$/;

notes.param("section", function (req, res, next) {
  if (!SAFE_NAME.test(req.params.section)) return next("route");

  res.locals.toc = TOC.map((section) => {
    section.isSelected = req.params.section === section.id ? "selected" : false;
    return section;
  });

  res.locals.section = "/about/" + req.params.section;
  next();
});

notes.param("article", function (req, res, next) {
  if (!SAFE_NAME.test(req.params.article)) return next("route");

  res.locals.toc = TOC.map((section) => {
    section.isSelected = req.params.section === section.id ? "selected" : false;
    section.items = section.items.map((article) => {
      article.isSelected =
        req.params.article === article.id ? "selected" : false;
      return article;
    });
    return section;
  });

  next();
});

notes.get("/", function (req, res, next) {
  res.locals.showToc = true;
  res.locals.selected.aboutIndex = "selected";

  res.locals.toc = TOC.map((section) => {
    section.isSelected = false;
    return section;
  });

  try {
    res.locals.body = marked.parse(
      fs.readFileSync(NOTES_DIRECTORY + "/README", "utf-8")
    );
  } catch (e) {}

  next();
});

notes.get("/:section", function (req, res, next) {
  res.locals.toc = TOC.map((section) => {
    section.isSelected = req.params.section === section.id ? "selected" : false;

    if (section.items) {
      section.items = section.items.map((article) => {
        article.isSelected = false;
        return article;
      });
    }

    return section;
  });

  try {
    res.locals.body = marked.parse(
      fs.existsSync(NOTES_DIRECTORY + "/" + req.params.section + ".txt")
        ? fs.readFileSync(
            NOTES_DIRECTORY + "/" + req.params.section + ".txt",
            "utf-8"
          )
        : fs.readFileSync(
            NOTES_DIRECTORY + "/" + req.params.section + "/README",
            "utf-8"
          )
    );
  } catch (e) {}

  next();
});

// Hack to allow us to place some articles higher than
// others. This map allows us to retrieve
// notes/business/-principles.txt from disk correctly
const SORTING_MAP = {
  principles: "-principles",
  tools: "-tools",
  technique: "-technique",
};

notes.get("/:section/:article", function (req, res, next) {
  res.locals.toc = TOC.map((section) => {
    section.isSelected = req.params.section === section.id ? "selected" : false;

    if (section.items) {
      section.items = section.items.map((article) => {
        article.isSelected =
          req.params.article === article.id && req.params.section === section.id
            ? "selected"
            : false;
        return article;
      });
    }

    return section;
  });

  try {
    let article = SORTING_MAP[req.params.article] || req.params.article;
    res.locals.body = marked.parse(
      fs.readFileSync(
        NOTES_DIRECTORY + "/" + req.params.section + "/" + article + ".txt",
        "utf-8"
      )
    );
  } catch (e) {}
  next();
});

notes.get(
  ["/", "/:section/:article", "/:section"],
  async function (req, res, next) {
    // For some reason we couldn't find the file
    if (!res.locals.body) return next();

    // Curly quotes and the other typography the documentation's pages get
    // when they are built (build/html.js), for the notes rendered here
    const $ = cheerio.load(res.locals.body, { decodeEntities: false }, false);
    typeset($);
    res.locals.body = $.html();

    // The page's title heads the column (about/template.html), for screen
    // readers only on the index, whose list of pages starts with About. The
    // index's first paragraph, the intro, isn't shown
    const title = /^\s*<h1[^>]*>([\s\S]*?)<\/h1>\s*/.exec(res.locals.body);

    if (title) {
      res.locals.aboutTitle = title[1];
      res.locals.body = res.locals.body.slice(title[0].length);
    } else {
      res.locals.aboutTitle = res.locals.title;
    }

    const intro =
      req.path === "/" && /^<p>([\s\S]*?)<\/p>\s*/.exec(res.locals.body);

    if (intro) res.locals.body = res.locals.body.slice(intro[0].length);
    res.locals.aboutTitleClass = req.path === "/" ? "visually-hidden" : "";

    // Below the index, the title is a breadcrumb trail from About, as the
    // documentation's (about/template.html, css/public-pages.css); the h1
    // stays for screen readers
    if (req.params.section) {
      const section = TOC.find(({ id }) => id === req.params.section);
      const trail = [{ url: "/about", label: "About" }];
      if (req.params.article && section)
        trail.push({ url: "/about/" + section.id, label: section.name });
      res.locals.aboutTrail = trail;
      res.locals.aboutTrailLast = cheerio
        .load(res.locals.aboutTitle, null, false)
        .text()
        .trim();
    }

    // Plain values for the section list's attributes (partials/
    // about-links.html): the class, and aria-current's value on the page
    // itself ("page") and the section it's in ("true")
    res.locals.aboutIndexCurrent = req.path === "/" ? "page" : "";
    res.locals.toc = (res.locals.toc || []).map((section) => {
      const items = (section.items || []).map((item) => ({
        ...item,
        className: item.isSelected ? "selected" : "",
        current: item.isSelected ? "page" : "",
      }));
      const inside = items.some((item) => item.className);
      let current = "";
      if (section.isSelected) {
        current = inside ? "true" : "page";
      }
      return {
        ...section,
        className: section.isSelected ? "selected" : "",
        current,
        items,
      };
    });

    // The index's own sections and the partials between them
    // (about/template.html): what's done and what's to do
    // (partials/about-work.html) after the second, History; then the
    // third and fourth, how Blot makes money and how it's built; then who
    // wrote the code (partials/about-people.html) before the rest. The
    // page is split before its third and fifth headings
    if (req.path === "/") {
      try {
        res.locals.aboutWork = await aboutWork();
      } catch (e) {
        res.locals.aboutWork = null;
      }
      const headings = [...res.locals.body.matchAll(/<h2[\s>]/g)];
      res.locals.aboutPeople = CONTRIBUTORS;
      if (headings.length >= 5) {
        const body = res.locals.body;
        res.locals.body = body.slice(0, headings[2].index);
        res.locals.bodyMiddle = body.slice(
          headings[2].index,
          headings[4].index
        );
        res.locals.bodyAfter = body.slice(headings[4].index);
      } else if (headings.length >= 3) {
        res.locals.bodyAfter = res.locals.body.slice(headings[2].index);
        res.locals.body = res.locals.body.slice(0, headings[2].index);
      }
    }

    res.render("about/template");
  }
);

// The About pages in a sidebar for a page outside this router (the Updates
// page, ./updates.js), which comes last in the list (partials/about-links.html)
function sidebar(res) {
  res.locals.aboutIndexCurrent = "";
  res.locals.updatesCurrent = "page";
  res.locals.updatesClass = "selected";
  res.locals.toc = TOC.map((section) => ({
    ...section,
    isSelected: false,
    className: "",
    current: "",
    items: [],
  }));
}

module.exports = notes;
module.exports.sidebar = sidebar;
