const { loadTemplates } = require("./build/templates");
const moment = require("moment");
const { url: cdnURL } = require("./tools/cdn-url-helper");

const audiences = new Map([
  ["album", "artists and photographers"],
  ["blog", "writers"],
  ["cv", "artists, researchers, developers and designers"],
  ["documentation", "researchers and developers"],
  ["event", "photographers and designers"],
  ["fieldnotes", "writers, researchers and developers"],
  ["gallery", "artists and photographers"],
  ["hypertext", "researchers and developers"],
  ["index", "writers, researchers and developers"],
  ["journal", "writers"],
  ["links", "writers, researchers and developers"],
  ["magazine", "writers"],
  ["notebook", "writers, researchers and developers"],
  ["organization", "designers"],
  ["portfolio", "artists, photographers and designers"],
  ["profile", "designers"],
  ["studio", "artists and designers"],
  ["text", "writers"],
  ["wireframe", "designers"],
  ["zine", "writers and artists"],
  ["keynote", "researchers, developers and designers"],
]);

const position = new Map(
  [...audiences.keys()].map((slug, index) => [slug, index])
);

// The homepage's tools section: file types, ways to sync and apps, mixed
// and in rough order of popularity, shown in three columns. Each links to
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
  ["/how/tools/lightroom", "Lightroom", "/how/tools/icons/lightroom.png"],
  ["/how/tools/typora", "Typora", "/how/tools/icons/typora.png"],
  ["/how/files/html", "HTML", "/how/files/icons/html.svg"],
  [
    "/how/tools/sublime-text",
    "Sublime Text",
    "/how/tools/icons/sublime-text.ico",
  ],
  ["/how/files/bookmarks", "Bookmarks", "/how/files/icons/bookmarks.svg"],
  ["/how/tools/vim", "Vim", "/how/tools/icons/vim.ico"],
  ["/how/tools/emacs", "Emacs", "/how/tools/icons/emacs.png"],
  ["/how/tools/darktable", "darktable", "/how/tools/icons/darktable.ico"],
].map(([href, name, icon]) => ({ href, name, icon }));

// How many templates the homepage shows: two rows of three
const TEMPLATES = 6;

// How many days of work the homepage's timeline shows
const DONE = 4;

// The timeline (index.html, Recently done): a row per day with work on it,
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
// two rows of eight cards on a wide screen
const PEOPLE = 16;

module.exports = async function home(req, res) {
  const templates = await loadTemplates();
  const order = (slug) => position.get(slug) ?? position.size;

  res.locals.title = "Blot";
  res.locals.description = "Turns a folder into a website";
  res.locals.hide_title_suffix = true;
  res.locals.mainClass = "home-content";
  res.locals.homeTemplates = templates
    .sort(
      (a, b) => order(a.slug) - order(b.slug) || a.name.localeCompare(b.name)
    )
    .map((template) => ({
      ...template,
      audience: audiences.get(template.slug),
    }))
    .slice(0, TEMPLATES);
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
  res.locals.homeDone = timeline(res.locals.days);
  res.locals.homeHasDone = res.locals.homeDone.length > 0;
  res.render("index");
};
