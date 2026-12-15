const { loadTemplates, popular, withLoading } = require("./build/templates");
const { people } = require("./discover");
const aboutWork = require("./tools/about-work");

// The homepage's tools section (./home-tools.js)
const homeTools = require("./home-tools");

// How many people the strip under the hero shows: two rows of six, the
// last cell a button on to Discover; narrower, the first seven, four to a
// row, and on phones the first five (css/home.css)
const STRIP_PEOPLE = 11;
// The group the strip starts with, so its odd few hold one more of group 1
// (featured/mix.js); js/people-pick.js reads it from data-people-lead
const STRIP_LEAD = 1;

module.exports = async function home(req, res) {
  const templates = await loadTemplates();

  // "blot" alone is a common word, so the title says what Blot does
  res.locals.title = "Blot - Turn a folder into a website";
  // Search results cut this off at about 155 characters, after "fonts and"
  res.locals.description =
    "Turns a folder into a website. Each file in your folder becomes a post or a page. The template decides how your site looks. Change its colors, fonts and more with a few clicks.";
  res.locals.hide_title_suffix = true;
  // The WebSite and Organization markup (./structured-data.js): Google
  // takes the site name it shows above the address from it ("Blot", not
  // "blot.im")
  res.locals.homepage = true;
  res.locals.mainClass = "home-content";
  // Every template, in /templates' order, for the carousel (index.html)
  res.locals.homeTemplates = withLoading(popular(templates));
  const featured = res.locals.featured || {};
  res.locals.homeTools = homeTools.TOOLS;
  res.locals.homeToolsSprite = homeTools.SPRITE_PATH;
  res.locals.homeToolsSpriteWidth = homeTools.spriteWidth;
  // A few people under the hero, as Discover's People card shows them
  // (partials/discover-people-items.html)
  res.locals.stripPeople = {
    sites: await people(featured, STRIP_PEOPLE, STRIP_LEAD),
    count: STRIP_PEOPLE,
    lead: String(STRIP_LEAD),
  };
  // The file types' grid (views/how/supported_file_grid.html) without Org
  // Mode
  res.locals.homeFiles = true;
  // What's done and what's to do, as on About (partials/about-work.html)
  try {
    res.locals.aboutWork = await aboutWork();
  } catch (e) {
    res.locals.aboutWork = null;
  }
  res.render("index");
};
