// The root TODO file's headlines, for the Updates page's To do list
// (updates.js) and the About index's "What we're working on" (./about-work).
// An entry is a headline paragraph with its details in a list straight
// under it (see "The TODO file" in AGENTS.md). Only the headlines are
// published: the details are notes for whoever does the work. A list with
// no headline before it gives one item per point, and `---` separates
// groups.
const fs = require("fs-extra");
const { join } = require("path");
const { marked } = require("marked");
const cheerio = require("cheerio");
const eachTextNode = require("./typeset/eachTextNode");
const quotes = require("./typeset/quotes");
const root = require("../../helper/rootDir");

// The root TODO file. In development the compose files point
// BLOT_TODO_PATH at it through a mount of the checkout's folder, which,
// unlike a mount of the file itself, sees the new file when git replaces it
const PATH = process.env.BLOT_TODO_PATH || join(root, "TODO");

// [[{ html, text }, ...], ...]: each group's headlines, in order
function parse(source) {
  const groups = [[]];
  let previous = null;

  for (const token of marked.lexer(source)) {
    if (token.type === "space") continue;

    if (token.type === "hr") {
      if (groups[groups.length - 1].length) groups.push([]);
    } else if (token.type === "paragraph") {
      groups[groups.length - 1].push(item(token.text));
    } else if (token.type === "list" && previous !== "paragraph") {
      for (const point of token.items) {
        groups[groups.length - 1].push(item(point.text.split("\n")[0]));
      }
    }

    previous = token.type;
  }

  return groups.filter((group) => group.length);
}

// The headline as HTML for the Updates page, and as plain text for the
// About index's summaries
function item(markdown) {
  // With curly quotes, as the pages they appear on get when they are
  // built (build/html.js): the headlines go in afterwards. Only the
  // quotes, not typeset's dashes, so a headline about "--" keeps it
  // (in a paragraph, as typeset walks the text under the root element)
  const $ = cheerio.load(
    `<p>${marked.parseInline(markdown.trim())}</p>`,
    { decodeEntities: false },
    false
  );
  eachTextNode($, quotes);
  const p = $("p");
  return { html: p.html(), text: p.text() };
}

module.exports = async function todo() {
  let source;
  try {
    source = await fs.readFile(PATH, "utf-8");
  } catch (e) {
    return [];
  }
  return parse(source);
};
