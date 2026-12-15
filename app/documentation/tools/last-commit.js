// When the running code was last changed, for the public footer's "Updated
// …" (partials/footer.html, js/relative-dates.js): the newest commit's time.
// Production images have no .git, so CI records it in last-commit.json
// (build/latest-commits.js) before the image is built; without that file
// (local development, preview slots) git is asked. Read once per process,
// so a deploy, which starts new processes, brings the new date. Null when
// neither knows.
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const RECORD = path.join(__dirname, "../last-commit.json");
const REPO_ROOT = path.join(__dirname, "../../../");

function read() {
  try {
    return JSON.parse(fs.readFileSync(RECORD, "utf8")).date;
  } catch (e) {}
  try {
    return execFileSync("git", ["log", "-1", "--format=%cI"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch (e) {
    return null;
  }
}

function lastCommit() {
  const date = new Date(read() || NaN);
  if (isNaN(date)) return null;
  // In full, as 23 Nov 2026: the browser says how long ago, in hours, days,
  // weeks or months (js/relative-dates.js)
  const label = date
    .toLocaleDateString("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    })
    .replace("Sept", "Sep");
  const time = date.toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  });
  return { iso: date.toISOString(), label, title: `${label}, ${time} UTC` };
}

module.exports = lastCommit();
