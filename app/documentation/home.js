const { loadTemplates, popular } = require("./build/templates");
const { people } = require("./discover");
const moment = require("moment");

// The homepage's tools section: three rows of six apps, each with its kind
// under its name, the kinds mixed. Each links to its guide in
// views/how/tools; the icons are in views/how/tools/icons.
const tools = [
  ["obsidian", "Obsidian", "Writing", "png"],
  ["ia-writer", "iA Writer", "Writing", "png"],
  ["word", "Microsoft Word", "Writing", "png"],
  ["lightroom", "Lightroom", "Photos", "png"],
  ["google-docs", "Google Docs", "Writing", "png"],
  ["ulysses", "Ulysses", "Writing", "png"],
  ["bear", "Bear", "Writing", "png"],
  ["soundcloud", "SoundCloud", "Audio", "png"],
  ["typora", "Typora", "Writing", "png"],
  ["mailchimp", "Mailchimp", "Newsletter", "png"],
  ["shortcuts", "Shortcuts", "Automation", "png"],
  ["disqus", "Disqus", "Comments", "png"],
  ["bandcamp", "Bandcamp", "Audio", "png"],
  ["plausible", "Plausible", "Analytics", "png"],
  ["buttondown", "Buttondown", "Newsletter", "png"],
  ["zapier", "Zapier", "Automation", "png"],
  ["fathom", "Fathom", "Analytics", "png"],
  ["ifttt", "IFTTT", "Automation", "svg"],
].map(([slug, name, kind, extension]) => ({
  href: "/how/tools/" + slug,
  name,
  kind,
  icon: "/how/tools/icons/" + slug + "." + extension,
}));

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
      const daysAgo = moment()
        .startOf("day")
        .diff(date.clone().startOf("day"), "days");
      let label = date.format("MMM D");
      if (daysAgo === 0) label = "Today";
      else if (daysAgo === 1) label = "Yesterday";
      else if (daysAgo < 7) label = date.format("dddd");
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

// How many people the strip under the hero shows: two rows of five, the
// button on to Discover after the first; narrower, the first six, three to
// a row, and on phones the first five (css/home.css)
const STRIP_PEOPLE = 10;

module.exports = async function home(req, res) {
  const templates = await loadTemplates();

  res.locals.title = "Blot – Turn a folder into a website";
  res.locals.description =
    "Blot turns a folder into a website. Write in your favorite text editor or word processor and Blot publishes it.";
  res.locals.hide_title_suffix = true;
  res.locals.mainClass = "home-content";
  // Every template, in /templates' order, for the carousel (index.html)
  res.locals.homeTemplates = popular(templates);
  const featured = res.locals.featured || {};
  res.locals.homeTools = tools;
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
