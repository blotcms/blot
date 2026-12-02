// "What we're working on" on the About index and the homepage (views/
// partials/about-work.html): the latest changes and the TODO file's headlines, as
// the Updates page lists them (./git-commits, ./todo). Both are read from disk, so the lists are kept for a few
// minutes.
const { load } = require("./git-commits");
const readToDo = require("./todo");

const TTL = 5 * 60 * 1000;
const ITEMS = 30;
const LENGTH = 90;

let cached = null;
let cachedAt = 0;

// An entry's first sentence, as plain text, without its asides in
// brackets, and only the part before a colon when that names the thing
// ("Script runner: ...") rather than a word or two ("Sync: ...")
function summary(text) {
  let line = text
    .replace(/\s*\([^)]*\)/g, "")
    .replace(/\s+/g, " ")
    .trim();
  line = line.split(/(?<=\.)\s/)[0].replace(/[.;,:]$/, "");
  const colon = line.indexOf(": ");
  if (colon >= 20) line = line.slice(0, colon);
  if (line.length > LENGTH) line = line.slice(0, LENGTH - 1).trim() + "…";
  return line;
}

async function todo() {
  const groups = await readToDo();
  return groups
    .flat()
    .map((entry) => summary(entry.text))
    .filter(Boolean)
    .slice(0, ITEMS);
}

async function done() {
  const { days } = await load();
  return (days || [])
    .flatMap((day) => day.commits || [])
    .map((commit) => commit.message)
    .filter(Boolean)
    .slice(0, ITEMS);
}

module.exports = async function aboutWork() {
  if (cached && Date.now() - cachedAt < TTL) return cached;
  cached = { done: await done(), todo: await todo() };
  cachedAt = Date.now();
  return cached;
};
