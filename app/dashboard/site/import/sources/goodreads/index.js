const fs = require("fs-extra");
const parseCSV = require("dashboard/site/import/helper/csv");
const plainText = require("dashboard/site/import/helper/plain_text");
const importEntries = require("dashboard/site/import/helper/import_entries");
const lifecycle = require("dashboard/site/import/lifecycle");

// A Goodreads export (My Books → Import and export → Export Library) is
// goodreads_library_export.csv, one row per book on any of the person's
// shelves:
//
//   Book Id,Title,Author,Author l-f,Additional Authors,ISBN,ISBN13,My Rating,
//   Average Rating,Publisher,Binding,Number of Pages,Year Published,
//   Original Publication Year,Date Read,Date Added,Bookshelves,
//   Bookshelves with positions,Exclusive Shelf,My Review,Spoiler,
//   Private Notes,Read Count,Owned Copies
//
// (older exports call the first column Id and the second Name). Only a book
// with a review is imported: a book that was only shelved or rated has no
// writing. The private notes are never read.
//
// Each review becomes one post, titled "Middlemarch by George Eliot", dated
// the day the book was read (the day it was added, if it has no day read),
// with its shelves as tags, its rating as stars at the top of the post and
// as a Rating: line, and its ISBNs as ISBN: and ISBN13: lines.
//
// Goodreads wraps each ISBN as ="0143039946" (so a spreadsheet keeps its
// leading zeros) and writes a review's line breaks as <br/>. A review is HTML
// all the same: it may hold <i>, <b>, <a href> and <blockquote> tags and
// entities. So the tags are kept (the sandbox's parser reads them and the
// converter turns them into Markdown, as for any other source's HTML, never
// Node) and only the text between the tags goes through plainText, so a
// literal *asterisk* or # in a review stays as written rather than becoming
// Markdown. Two line breaks in a row are a new paragraph.

const NO_REVIEWS =
  "No reviews found. Upload the goodreads_library_export.csv file from your Goodreads export. Only books with a review are imported.";

// 2024/02/14 (or 2024-02-14) as noon UTC, so that no server time zone moves
// the day
function day(value) {
  const match = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/.exec(
    String(value || "").trim()
  );
  if (!match) return undefined;
  const ms = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    12
  );
  return Number.isFinite(ms) ? ms : undefined;
}

// ="0143039946" as 0143039946, or "" when it has no ISBN
function isbn(value) {
  const digits = String(value || "").replace(/[^0-9Xx]/g, "");
  return digits.length === 10 || digits.length === 13
    ? digits.toUpperCase()
    : "";
}

const ENTITY = /&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]*);/gi;

// The text between two tags: Markdown's characters escaped, its entities
// (already HTML) left alone
function text(segment) {
  const entities = [];
  const held = segment.replace(ENTITY, (entity) => {
    entities.push(entity);
    return "" + (entities.length - 1) + "";
  });
  return plainText(held).replace(/(\d+)/g, (_, i) => entities[i]);
}

// Some HTML as it is, with the text between its tags escaped
function escapeText(html) {
  return html
    .split(/(<\/?[a-z][^<>]*>)/i)
    .map((part, i) => (i % 2 ? part : text(part)))
    .join("");
}

const BREAK = /<br\s*\/?>/i;

// A review as HTML paragraphs
function reviewHTML(review) {
  const lines = review
    .replace(/\r\n?/g, "\n")
    // Two breaks in a row are a paragraph, one is a line break
    .replace(/(?:<br\s*\/?>\s*){2,}/gi, "\n\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .trim();
  const html = escapeText(lines);

  // A blockquote is set apart from the text on either side of it, and has
  // its own paragraphs and line breaks
  return html
    .split(/(<blockquote[\s>][\s\S]*?<\/blockquote>)/i)
    .map((part, i) => {
      if (i % 2 === 0) return paragraphs(part);
      const [, open, inner, close] =
        /^(<blockquote[^>]*>)([\s\S]*)(<\/blockquote>)$/i.exec(part);
      return open + "\n" + paragraphs(inner) + "\n" + close;
    })
    .filter(Boolean)
    .join("\n");
}

// Text whose blank lines separate paragraphs and whose other line breaks stay
function paragraphs(text) {
  return text
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map((paragraph) => "<p>" + paragraph.replace(/\n/g, "<br>\n") + "</p>")
    .join("\n");
}

// 4 as "★★★★", or "" for no rating (Goodreads writes 0)
function stars(rating) {
  return rating >= 1 && rating <= 5 ? "★".repeat(Math.round(rating)) : "";
}

function entry(row) {
  const review = (row["My Review"] || "").trim();
  const title = (row.Title || row.Name || "").replace(/\s+/g, " ").trim();
  // A review of nothing but line breaks has no writing
  if (!review.replace(new RegExp(BREAK, "gi"), "").trim() || !title)
    return null;

  const author = (row.Author || "").replace(/\s+/g, " ").trim();
  const rating = parseFloat(row["My Rating"]);
  const date = day(row["Date Read"]) || day(row["Date Added"]);

  const html = [];
  if (stars(rating)) html.push("<p>" + stars(rating) + "</p>");
  html.push(reviewHTML(review));

  const metadata = {};
  if (stars(rating)) metadata.rating = String(Math.round(rating));
  if (isbn(row.ISBN)) metadata.ISBN = isbn(row.ISBN);
  if (isbn(row.ISBN13)) metadata.ISBN13 = isbn(row.ISBN13);

  return {
    title: author ? `${title} by ${author}` : title,
    html: html.join("\n"),
    page: false,
    draft: false,
    tags: (row.Bookshelves || "")
      .split(",")
      .map((tag) => tag.trim())
      .filter(Boolean),
    dateStamp: date,
    created: date,
    updated: date,
    metadata,
  };
}

async function main(sourceFile, outputDirectory, status) {
  await fs.emptyDir(outputDirectory);
  status("Reading Goodreads export");

  const rows = parseCSV(await fs.readFile(sourceFile, "utf8"));
  lifecycle.check();
  if (
    rows.length &&
    !(("Title" in rows[0] || "Name" in rows[0]) && "My Review" in rows[0])
  )
    throw new Error(
      "This isn't Goodreads' goodreads_library_export.csv: it has no Title and My Review columns."
    );

  const entries = rows.map(entry).filter(Boolean);
  if (!entries.length) throw new Error(NO_REVIEWS);

  return importEntries(entries, outputDirectory, status);
}

module.exports = main;
module.exports.entry = entry;
module.exports.isbn = isbn;
module.exports.stars = stars;
module.exports.reviewHTML = reviewHTML;
