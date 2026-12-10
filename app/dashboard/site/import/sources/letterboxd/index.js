const fs = require("fs-extra");
const readZip = require("dashboard/site/import/helper/read_zip");
const parseCSV = require("dashboard/site/import/helper/csv");
const plainText = require("dashboard/site/import/helper/plain_text");
const importEntries = require("dashboard/site/import/helper/import_entries");
const lifecycle = require("dashboard/site/import/lifecycle");

// A Letterboxd export (Settings → Import & Export → Export your data) is a
// zip of CSV files. Only reviews.csv is read, one row per film the person
// wrote about:
//
//   Date,Name,Year,Letterboxd URI,Rating,Rewatch,Review,Tags,Watched Date
//
// A film that was only rated or logged has no row in reviews.csv, and a row
// with no review text is left out too: a post with nothing in it but stars
// isn't writing. The diary, ratings and watchlist files are never opened.
// A person can upload reviews.csv on its own.
//
// Each review becomes one post, titled "Paris, Texas (1984)", dated the day
// the film was watched (the day the review was written, if the row has no
// watched date), with its tags, its rating as a Rating: line and as stars at
// the top of the post, and a link back to the film's page on Letterboxd,
// whose address is also in the post's metadata (a Link: is the post's own
// address on the site, which this is not).
//
// The review is not plain text. Letterboxd keeps it as HTML: entities for
// the characters HTML needs (&quot;, &#39;), a few inline tags (<i>, <b>,
// <em>, <strong>, <a href>) and, in newer reviews, <p> and <blockquote>.
// Older reviews have no <p>: their paragraphs are separated by a blank line
// and a single line break is a line break. So the tags are kept (the
// sandbox's parser reads them and the converter turns them into Markdown,
// as for any other source's HTML, never Node) and only the text between
// the tags goes through plainText, so a literal *asterisk* or # in a review
// stays as written rather than becoming Markdown.

const REVIEWS = "reviews.csv";

const NO_REVIEWS =
  "No reviews found. Upload the .zip file Letterboxd exported, or its reviews.csv file.";

// 2024-01-06 as noon UTC, so that no server time zone moves the day
function day(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || "").trim());
  if (!match) return undefined;
  const ms = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    12
  );
  return Number.isFinite(ms) ? ms : undefined;
}

// 4.5 as "★★★★½", or "" for no rating
function stars(rating) {
  if (!(rating >= 0.5 && rating <= 5)) return "";
  const whole = Math.floor(rating);
  return "★".repeat(whole) + (rating - whole >= 0.5 ? "½" : "");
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

// A review as HTML paragraphs
function reviewHTML(review) {
  const html = escapeText(review.replace(/\r\n?/g, "\n").trim());
  // Newer reviews are in paragraphs already
  if (/<p[\s>]/i.test(html)) return html;

  // An older review's paragraphs are set apart by a blank line. A blockquote
  // is set apart from the text on either side of it, and has its own
  // paragraphs and line breaks.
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

function escapeAttribute(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;");
}

function entry(row) {
  const review = (row.Review || "").trim();
  const name = (row.Name || "").replace(/\s+/g, " ").trim();
  if (!review || !name) return null;

  const year = (row.Year || "").trim();
  const rating = parseFloat(row.Rating);
  const uri = (row["Letterboxd URI"] || "").trim();
  const linked = /^https?:\/\//i.test(uri);
  const date = day(row["Watched Date"]) || day(row.Date);

  const html = [];
  if (stars(rating)) html.push("<p>" + stars(rating) + "</p>");
  html.push(reviewHTML(review));
  if (linked)
    html.push(`<p><a href="${escapeAttribute(uri)}">On Letterboxd</a></p>`);

  const metadata = {};
  if (stars(rating)) metadata.rating = String(rating);
  if (linked) metadata.letterboxd = uri;

  return {
    title: year ? `${name} (${year})` : name,
    html: html.join("\n"),
    page: false,
    draft: false,
    tags: (row.Tags || "")
      .split(",")
      .map((tag) => tag.trim())
      .filter(Boolean),
    dateStamp: date,
    created: date,
    updated: date,
    metadata,
  };
}

// The text of reviews.csv in an upload, which is a zip or the file itself
async function readSource(sourceFile) {
  const handle = await fs.open(sourceFile, "r");
  const head = Buffer.alloc(2);
  try {
    await fs.read(handle, head, 0, 2, 0);
  } finally {
    await fs.close(handle);
  }

  if (head[0] !== 0x50 || head[1] !== 0x4b)
    return fs.readFile(sourceFile, "utf8");

  let files = await readZip(sourceFile, { only: [REVIEWS] });
  // A zip that was unzipped and zipped again has the files in a folder
  if (!files.has(REVIEWS)) {
    const all = await readZip(sourceFile);
    const name = [...all.keys()].find((path) => path.endsWith("/" + REVIEWS));
    files = name ? new Map([[REVIEWS, all.get(name)]]) : files;
  }
  if (!files.has(REVIEWS))
    throw new Error(
      "This zip has no reviews.csv. Upload the .zip file Letterboxd exported, without unzipping it."
    );
  return files.get(REVIEWS).toString("utf8");
}

async function main(sourceFile, outputDirectory, status) {
  await fs.emptyDir(outputDirectory);
  status("Reading Letterboxd export");

  const rows = parseCSV(await readSource(sourceFile));
  lifecycle.check();
  if (rows.length && !("Review" in rows[0] && "Name" in rows[0]))
    throw new Error(
      "This isn't Letterboxd's reviews.csv: it has no Name and Review columns."
    );

  const entries = rows.map(entry).filter(Boolean);
  if (!entries.length) throw new Error(NO_REVIEWS);

  return importEntries(entries, outputDirectory, status);
}

module.exports = main;
module.exports.entry = entry;
module.exports.stars = stars;
module.exports.reviewHTML = reviewHTML;
