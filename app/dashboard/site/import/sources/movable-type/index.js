const fs = require("fs-extra");
const { basename } = require("path");
const { marked } = require("marked");
const readZip = require("dashboard/site/import/helper/read_zip");
const importEntries = require("dashboard/site/import/helper/import_entries");
const lifecycle = require("dashboard/site/import/lifecycle");

// A Movable Type export ("Import/Export" → Export Entries) is one plain-text
// file, and Typepad's export is the same format. Entries are separated by a
// line of eight dashes. Each starts with lines of "KEY: value" (AUTHOR, TITLE,
// BASENAME, STATUS, CONVERT BREAKS, PRIMARY CATEGORY, CATEGORY, DATE, TAGS and
// others), then sections separated by a line of five dashes, each opening with
// its name on a line of its own: BODY, EXTENDED BODY, EXCERPT, KEYWORDS and any
// number of COMMENT and PING sections. A body line that is itself a row of
// dashes is written with a tab after it.
//
// The importer reads the entries and the .txt file inside a zip of one. BODY
// and EXTENDED BODY make the post, EXCERPT its summary, CATEGORY and TAGS its
// tags. Comments, pings, keywords and the author are never read.
//
// CONVERT BREAKS says how the body is written:
//   0, richtext, blank or anything unknown (textile too)  HTML, kept as it is
//   1, __default__, convert_breaks   plain text: a blank line starts a
//                                    paragraph and a single line break is a
//                                    <br>, as Movable Type showed it
//   markdown, markdown_with_smartypants   Markdown, turned into HTML here so
//                                    its images are downloaded like the rest
// The HTML is parsed only in the sandbox, as for every importer.
//
// The export has no address for a post (it depends on the blog's archive
// settings), so no link is set.

const ENTRY_END = /^-{8} *$/;
const SECTION_END = /^-{5} *$/;
const SECTION = /^(BODY|EXTENDED BODY|EXCERPT|KEYWORDS|COMMENT|PING):[ \t]*$/;
const FIELD = /^([A-Z][A-Z ]*?)[ \t]*:[ \t]*(.*?)[ \t]*$/;
const BLOCK =
  /^<\/?(p|div|ul|ol|li|h[1-6]|blockquote|pre|table|thead|tbody|tr|td|th|hr|form|figure|dl|dt|dd|center|address|fieldset|script|style)\b/i;

const NO_ENTRIES =
  "No entries found. Upload the .txt file from Movable Type's or Typepad's export, or a .zip of it.";

// "11/13/2008 02:16:10 PM", or with a 24 hour clock. The export names no time
// zone, so the time is kept as written.
function parseDate(text) {
  const match =
    /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)?)?/i.exec(
      (text || "").trim()
    );
  if (!match) return undefined;
  let hour = Number(match[4] || 0);
  const meridian = (match[7] || "").toUpperCase();
  if (meridian === "PM" && hour < 12) hour += 12;
  if (meridian === "AM" && hour === 12) hour = 0;
  // In the server's own zone, which is the one the Date line is written in
  const ms = new Date(
    Number(match[3]),
    Number(match[1]) - 1,
    Number(match[2]),
    hour,
    Number(match[5] || 0),
    Number(match[6] || 0)
  ).valueOf();
  return Number.isFinite(ms) ? ms : undefined;
}

// 'a, "b c", d' → ["a", "b c", "d"]. Tags that start with @ are private in
// Movable Type and are left out.
function parseTags(text) {
  const tags = [];
  const pattern = /\s*(?:"([^"]*)"|([^,]+))/g;
  let match;
  while ((match = pattern.exec(text || ""))) {
    const tag = (match[1] !== undefined ? match[1] : match[2]).trim();
    if (tag && !tag.startsWith("@")) tags.push(tag);
  }
  return tags;
}

// The entries of an export as { fields, sections } where fields maps a key to
// its values and sections maps BODY, EXTENDED BODY and so on to their text
function parse(text) {
  const entries = [];
  let entry = null;
  let section = null;
  let afterSeparator = false;

  const start = () => {
    entry = { fields: {}, sections: {} };
    section = null;
    afterSeparator = false;
  };
  const finish = () => {
    if (entry) {
      for (const name of Object.keys(entry.sections))
        // Blank lines at either end go, but not the indentation of the first
        // line, which may open a code block
        entry.sections[name] = entry.sections[name]
          .join("\n")
          .replace(/^(?:[ \t]*\n)+/, "")
          .trimEnd();
      entries.push(entry);
    }
    entry = null;
  };

  for (const line of (text.charCodeAt(0) === 0xfeff
    ? text.slice(1)
    : text
  ).split(/\r\n|\r|\n/)) {
    if (ENTRY_END.test(line)) {
      finish();
      continue;
    }
    if (!entry) {
      if (!line.trim()) continue;
      start();
    }
    if (SECTION_END.test(line)) {
      section = "NONE";
      afterSeparator = true;
      continue;
    }

    const opening = SECTION.exec(line);
    if (opening && (afterSeparator || section === null)) {
      afterSeparator = false;
      // Only the first of each is the post's; comments and pings are skipped
      if (opening[1] in entry.sections) section = "NONE";
      else {
        section = opening[1];
        entry.sections[section] = [];
      }
      continue;
    }
    if (afterSeparator) {
      // Blank lines between sections; anything else is a section of a kind
      // this doesn't know
      if (line.trim()) afterSeparator = false;
      continue;
    }

    if (section === null) {
      const field = FIELD.exec(line);
      if (field)
        (entry.fields[field[1]] = entry.fields[field[1]] || []).push(field[2]);
    } else if (section !== "NONE") {
      // A row of dashes in a body is written with a tab after it
      const own = /^(-{5}|-{8})\t$/.exec(line);
      entry.sections[section].push(own ? own[1] : line);
    }
  }
  finish();

  return entries.filter(
    (item) =>
      !("NO ENTRY" in item.fields) &&
      (item.fields.TITLE ||
        item.sections.BODY ||
        item.sections["EXTENDED BODY"])
  );
}

// Plain text as Movable Type's default filter showed it, as HTML. Nothing is
// escaped: the author wrote HTML in it.
function convertBreaks(text) {
  // Preformatted blocks are kept exactly as written, whatever blank lines
  // they hold
  const kept = [];
  const lower = text.toLowerCase();
  let rest = "";
  let from = 0;
  for (;;) {
    const start = lower.indexOf("<pre", from);
    const end = start < 0 ? -1 : lower.indexOf("</pre>", start);
    if (end < 0) break;
    kept.push(text.slice(start, end + 6));
    rest +=
      text.slice(from, start) + "\n\n\uE000" + (kept.length - 1) + "\uE000\n\n";
    from = end + 6;
  }
  text = rest + text.slice(from);

  return text
    .split(/\n[ \t]*\n+/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map((paragraph) =>
      /^\uE000\d+\uE000$/.test(paragraph)
        ? kept[Number(paragraph.slice(1, -1))]
        : BLOCK.test(paragraph)
          ? paragraph
          : "<p>" + paragraph.replace(/\n/g, "<br>\n") + "</p>"
    )
    .join("\n\n");
}

function toHTML(text, setting) {
  const mode = String(setting || "0")
    .trim()
    .toLowerCase();
  if (/markdown/.test(mode))
    return marked.parse(text, { gfm: true, async: false });
  if (mode === "1" || mode === "__default__" || mode === "convert_breaks")
    return convertBreaks(text);
  return text;
}

// A name for an entry with no title and no basename: its first words
const NAME_WORDS = 6;
function nameOf(html) {
  const words = html
    // No < inside, so a run of unclosed ones can't make this quadratic
    .replace(/<[^<>]*>/g, " ")
    .replace(/&[a-z]+;|&#\d+;/gi, " ")
    .match(/[\p{L}\p{N}][\p{L}\p{N}'’]*/gu);
  return words ? words.slice(0, NAME_WORDS).join(" ") : "";
}

function toEntry(item) {
  const first = (key) => (item.fields[key] || [])[0] || "";
  const body = [item.sections.BODY, item.sections["EXTENDED BODY"]]
    .filter(Boolean)
    .join("\n\n");
  const html = body ? toHTML(body, first("CONVERT BREAKS")) : "";
  const title = first("TITLE");

  const tags = [];
  const seen = new Set();
  for (const tag of [
    ...(item.fields["PRIMARY CATEGORY"] || []),
    ...(item.fields.CATEGORY || []),
    ...parseTags(first("TAGS")),
  ]) {
    const name = tag.trim();
    if (name && !seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase());
      tags.push(name);
    }
  }

  const date = parseDate(first("DATE"));
  const summary = (item.sections.EXCERPT || "").replace(/\s+/g, " ").trim();

  return {
    title,
    slug: first("BASENAME") || (title ? undefined : nameOf(html)) || undefined,
    html,
    page: false,
    draft: /^(draft|hold|unpublish|review|junk)/i.test(first("STATUS")),
    summary: summary || undefined,
    tags,
    dateStamp: date,
    created: date,
    updated: date,
    metadata: {},
  };
}

async function readTexts(sourceFile) {
  const handle = await fs.open(sourceFile, "r");
  const head = Buffer.alloc(4);
  try {
    await fs.read(handle, head, 0, 4, 0);
  } finally {
    await fs.close(handle);
  }

  if (head[0] === 0x50 && head[1] === 0x4b) {
    const files = await readZip(sourceFile);
    const found = [...files.keys()]
      .filter(
        (path) =>
          /\.txt$/i.test(path) &&
          !/(^|\/)(__MACOSX\/|\.)/.test(path) &&
          !/^(readme|license)/i.test(basename(path))
      )
      .sort();
    if (!found.length)
      throw new Error(
        "This zip has no .txt file. Upload the .txt file from Movable Type's or Typepad's export, or a .zip of it."
      );
    return found.map((path) => files.get(path).toString("utf8"));
  }

  return [await fs.readFile(sourceFile, "utf8")];
}

async function main(sourceFile, outputDirectory, status) {
  await fs.emptyDir(outputDirectory);
  status("Reading Movable Type export");

  const items = [];
  for (const text of await readTexts(sourceFile))
    for (const item of parse(text)) items.push(item);
  lifecycle.check();

  const entries = items
    .map(toEntry)
    .filter((entry) => entry.html.trim() || entry.title);
  if (!entries.length) throw new Error(NO_ENTRIES);

  return importEntries(entries, outputDirectory, status);
}

module.exports = main;
module.exports.parse = parse;
module.exports.parseDate = parseDate;
module.exports.parseTags = parseTags;
module.exports.convertBreaks = convertBreaks;
module.exports.toHTML = toHTML;
module.exports.toEntry = toEntry;
