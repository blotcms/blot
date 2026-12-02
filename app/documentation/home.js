const { loadTemplates, popular, withLoading } = require("./build/templates");
const { people } = require("./discover");
const moment = require("moment");

// The homepage's tools section (./home-tools.js)
const homeTools = require("./home-tools");

// How many days of work the homepage's timeline shows
const DONE = 4;

// The timeline (index.html, Updates): a row per day with work on it,
// newest first, each with the day, how many changes and the newest one.
// ./tools/git-commits puts the days in res.locals.days.
function timeline(days) {
  return (days || [])
    .filter((day) => day.commits && day.commits.length)
    .slice(0, DONE)
    .map((day, i) => {
      const latest = day.commits[0];
      const date = moment(latest.date);
      // In full: js/relative-dates.js says "Today", "Yesterday" or "3 days
      // ago" in the viewer's own calendar, as the page is cached
      const label = date.format("D MMM YYYY");
      const count = day.commits.length;
      return {
        label,
        datetime: date.format("YYYY-MM-DD"),
        count: count === 1 ? "1 change" : `${count} changes`,
        hash: latest.hash,
        message: latest.message,
        className: i === 0 ? "is-latest" : "",
      };
    });
}

// How many people the strip under the hero shows: two rows of six, the
// button on to Discover under the heading; narrower, the first eight, four
// to a row, and on phones the first six (css/home.css)
const STRIP_PEOPLE = 12;

module.exports = async function home(req, res) {
  const templates = await loadTemplates();

  res.locals.title = "Blot – Turn a folder into a website";
  res.locals.description =
    "Blot turns a folder into a website. Write in your favorite text editor or word processor and Blot publishes it.";
  res.locals.hide_title_suffix = true;
  res.locals.mainClass = "home-content";
  // Every template, in /templates' order, for the carousel (index.html)
  res.locals.homeTemplates = withLoading(popular(templates));
  const featured = res.locals.featured || {};
  res.locals.homeTools = homeTools.TOOLS;
  res.locals.homeToolsSprite = homeTools.SPRITE_PATH;
  res.locals.homeToolsSpriteWidth = homeTools.spriteWidth;
  // A few people under the hero, as Discover's People card shows them
  // (partials/discover-people-items.html)
  res.locals.stripPeople = { sites: await people(featured, STRIP_PEOPLE) };
  // The file types' grid (views/how/supported_file_grid.html) without Org
  // Mode
  res.locals.homeFiles = true;
  res.locals.homeDone = timeline(res.locals.days);
  res.locals.homeHasDone = res.locals.homeDone.length > 0;
  res.render("index");
};
