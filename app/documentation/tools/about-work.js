// The About index's "What we're working on" section (views/partials/
// about-work.html): the latest changes, as the Updates page lists them
// (./git-commits), and the first line of each entry in the TODO file, which
// the Updates page shows in full. Both are read from disk, so the lists are
// kept for a few minutes.
const fs = require("fs-extra");
const { join } = require("path");
const { marked } = require("marked");
const cheerio = require("cheerio");
const root = require("helper/rootDir");
const { load } = require("./git-commits");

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
  let source;
  try {
    source = await fs.readFile(join(root, "TODO"), "utf-8");
  } catch (e) {
    return [];
  }
  const $ = cheerio.load(marked.parse(source));
  const entries = [];
  $("body")
    .children()
    .each((i, el) => {
      if (el.tagName === "ul" || el.tagName === "ol") {
        $(el)
          .children("li")
          .each((j, li) => {
            const item = $(li).clone();
            item.children("ul, ol").remove();
            entries.push(item.text());
          });
      } else if (el.tagName === "p") {
        entries.push($(el).text());
      }
    });
  return entries.map(summary).filter(Boolean).slice(0, ITEMS);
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
