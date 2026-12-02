const fs = require("fs-extra");
const { join } = require("path");
const moment = require("moment");
const { views_directory } = require("config");
const { replace: curlQuotes } = require("./typeset/quotes");

const OUTPUT_PATH = join(views_directory, "git-commits.json");

// Ignores merge commits since they're not useful to readers
// Ignores commits mentioning 'commit' since they're not useful to readers
// Ignores commits to yml test file since there are so many of them
// Ignores commits to todo file since there are so many of them
// Ignores commits with links since they're ugly
const bannedWords = [
  "merge",
  "typo",
  "commit",
  ".yml",
  "todo",
  "://",
  "dockerfile",
];
const bannedWordsRegEx = new RegExp(bannedWords.join("|"), "i");

// Commit titles start with a verb in the third person ("Adds", "Fixes";
// see "Commit messages and pull request titles" in AGENTS.md). Done lists
// finished work, so the first word becomes the past tense
const commitMessageMap = {
  Adds: "Added",
  Cleans: "Cleaned",
  Changes: "Changed",
  Documents: "Documented",
  Extends: "Extended",
  Fixes: "Fixed",
  Finishes: "Finished",
  Improves: "Improved",
  Makes: "Made",
  Modifies: "Modified",
  Moves: "Moved",
  Removes: "Removed",
  Replaces: "Replaced",
  Restores: "Restored",
  Simplifies: "Simplified",
  "Speeds up": "Sped up",
  Stops: "Stopped",
  Tweaks: "Tweaked",
  "Updates to": "Updated",
  Updates: "Updated",
};

// Only the first word: "Fixes a page that adds..." keeps its "adds"
const commitMessageMapRegEx = new RegExp(
  "^(?:" +
    Object.keys(commitMessageMap)
      .sort((a, b) => b.length - a.length) // Sort to match longer keys first
      .join("|") +
    ")\\b"
);

const load = async () => {
  try {
    return await fs.readJSON(OUTPUT_PATH);
  } catch (e) {
    return { recent_commits: [], days: [] };
  }
};

// Each day's heading is the date in full, as the page is cached;
// js/relative-dates.js says "Today", "Yesterday" or "3 days ago" in the
// viewer's own calendar
const DATE_FORMAT = "D MMM YYYY";

function format({ recent_commits, days }) {
  return {
    recent_commits,
    days: days.map((dayGroup) => {
      const commits = dayGroup.commits.map((commit) => ({
        ...commit,
        time: moment(commit.date).format(DATE_FORMAT),
      }));

      return {
        day: commits[0].time,
        datetime: moment(commits[0].date).format("YYYY-MM-DD"),
        commits,
      };
    }),
  };
}

// The formatted list, kept until the build writes a new file: reading and
// formatting a few hundred commits took 10 to 80ms of each homepage request
let cached = { key: null, formatted: null };

const middleware = async (req, res, next) => {
  try {
    const stat = await fs.stat(OUTPUT_PATH).catch(() => null);
    const key = stat ? stat.mtimeMs + ":" + stat.size : "none";

    if (cached.key !== key) cached = { key, formatted: format(await load()) };

    const { recent_commits, days } = cached.formatted;

    // Relative to now, so worked out on each request; there are only a few
    res.locals.recent_commits = recent_commits.map((commit) => ({
      ...commit,
      fromNow: moment(commit.date).fromNow(),
    }));
    res.locals.days = days;
    return next();
  } catch (e) {
    console.log("News page: error fetching git commits");
    console.log(e);
    res.locals.recent_commits = [];
    res.locals.days = [];
    return next();
  }
};

const build = async () => {
  try {
    // Fetch the latest commits from the GitHub API
    const response = await fetch(
      "https://api.github.com/repos/blotcms/blot/commits?per_page=300",
      {
        headers: {
          "User-Agent": "GitHub-Commit-Fetcher",
          // Optional: Add your GitHub Personal Access Token if rate limits are an issue
          // Authorization: `Bearer YOUR_PERSONAL_ACCESS_TOKEN`
        },
      }
    );

    if (!response.ok) {
      throw new Error(
        `GitHub API responded with status ${response.status}: ${response.statusText}`
      );
    }

    const data = await response.json();

    const commits = [];
    const messageMap = {};

    data.forEach((commitData) => {
      const commit = commitData.commit;
      const message = commit.message;
      const author = commit.author?.name || "Unknown";
      const hash = commitData.sha || "Unknown";
      const date = new Date(commit.author?.date || Date.now());

      let formattedMessage = message.split("\n")[0].trim(); // Use only the first line of the commit message

      if (!formattedMessage || bannedWordsRegEx.test(formattedMessage)) return;

      // Adjust tenses in the commit message
      formattedMessage = formattedMessage.replace(
        commitMessageMapRegEx,
        (matched) => {
          return commitMessageMap[matched];
        }
      );

      // Remove references like (#393) or * at the end of commit messages
      if (formattedMessage.indexOf("(#") > -1)
        formattedMessage = formattedMessage.slice(
          0,
          formattedMessage.indexOf("(#")
        );
      if (formattedMessage.indexOf("*") > -1)
        formattedMessage = formattedMessage.slice(
          0,
          formattedMessage.indexOf("*")
        );

      // Curly quotes and apostrophes, as the pages they appear on get when
      // they are built (build/html.js): the messages go in afterwards
      formattedMessage = curlQuotes(formattedMessage.trim());

      // Prevent duplicate messages
      if (messageMap[formattedMessage]) return;
      messageMap[formattedMessage] = true;

      commits.push({
        author,
        hash,
        date,
        message: formattedMessage,
      });
    });

    const days = commits.reduce((groupedDays, commit) => {
      const day = moment(commit.date).format("MMM D, YYYY");
      if (!groupedDays[day]) groupedDays[day] = [];
      groupedDays[day].push(commit);
      return groupedDays;
    }, {});

    const daysArray = Object.entries(days).map(([day, commits]) => ({
      day,
      commits,
    }));

    const recent_commits = commits.slice(0, 5);

    await fs.outputJSON(OUTPUT_PATH, { recent_commits, days: daysArray });
  } catch (error) {
    console.error("Error fetching commits from GitHub API:", error);
    throw error;
  }
};

module.exports = { middleware, build, load };
