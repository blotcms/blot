const { loadTemplates, popular } = require("./build/templates");
const { people } = require("./discover");
const moment = require("moment");
const { url: cdnURL } = require("./tools/cdn-url-helper");

// The homepage's tools section: file types, ways to sync and apps, mixed
// and in rough order of popularity: four rows of three. Each links to
// its guide; the icons are in views/how/files/icons, views/images/sync and
// views/how/tools/icons.
const tools = [
  ["/how/files/markdown", "Markdown", "/how/files/icons/markdown.svg"],
  ["/how/sync/dropbox", "Dropbox", "/images/sync/dropbox.svg"],
  ["/how/files/images", "Images", "/how/files/icons/images.svg"],
  ["/how/sync/icloud", "iCloud", "/images/sync/icloud.svg"],
  ["/how/files/google-docs", "Google Docs", "/how/files/icons/google-docs.svg"],
  ["/how/tools/obsidian", "Obsidian", "/how/tools/icons/obsidian.png"],
  ["/how/files/word-documents", "Word", "/how/files/icons/word-documents.svg"],
  ["/how/sync/git", "Git", "/images/sync/git.svg"],
  ["/how/sync/google-drive", "Google Drive", "/images/sync/google-drive.svg"],
  ["/how/tools/ia-writer", "iA Writer", "/how/tools/icons/ia-writer.png"],
  ["/how/tools/bear", "Bear", "/how/tools/icons/bear.png"],
  ["/how/tools/ulysses", "Ulysses", "/how/tools/icons/ulysses.png"],
].map(([href, name, icon]) => ({ href, name, icon }));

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

// How many people (featured sites, from ./featured) the homepage shows:
// two rows of six cards on a wide screen
const PEOPLE = 12;

// How many people the strip under the hero shows: two rows of five, the
// button on to Discover after the first; narrower, the first six, three to
// a row, and on phones the first five (css/home.css)
const STRIP_PEOPLE = 10;

module.exports = async function home(req, res) {
  const templates = await loadTemplates();

  res.locals.title = "Blot";
  res.locals.description = "Turns a folder into a website";
  res.locals.hide_title_suffix = true;
  res.locals.mainClass = "home-content";
  // Every template, in /templates' order, for the carousel (index.html)
  res.locals.homeTemplates = popular(templates);
  const featured = res.locals.featured || {};
  // Each person's card: the avatar, the name, and the role, which is the
  // bio from featured/sites.txt (a word or two, capitalised by ./featured)
  res.locals.homePeople = (featured.sites || [])
    .slice(0, PEOPLE)
    .map((site) => ({
      name: site.name,
      link: site.link,
      role: site.bio,
      image_url: cdnURL(site.image),
    }));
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
