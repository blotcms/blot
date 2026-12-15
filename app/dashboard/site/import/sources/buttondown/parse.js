const parseCSV = require("dashboard/site/import/helper/csv");
const markdownToHTML = require("dashboard/site/import/helper/markdown_to_html");
const { tags, time, nameOf } = require("../bear-blog/parse");

// Buttondown's export of a newsletter's emails (the Emails page, Export; see
// docs.buttondown.com/data-exports-email) is a CSV with a row per email and a
// Markdown file of each email's body. The documented columns are
//
//   id, secondary_id, subject, publish_date, source, email_type, slug
//
// and the bodies are files named after the slug (emails/<slug>.md), with
// Markdown that may hold HTML. Nothing in the export was seen first hand, so
// the columns are found by name, any others are ignored (description and tags
// are read if they are there), a body is matched by slug, id or secondary_id,
// and a JSON file of the same rows (which Buttondown offers instead of the
// CSV, perhaps with each body in it) is read the same way.
//
// An email that isn't public (private, premium) or has no publish date
// becomes a draft, so nothing written for subscribers alone is published.

// A row's columns by their names, lower case with underscores
function normalize(record) {
  const row = {};
  for (const [name, value] of Object.entries(record || {}))
    row[
      String(name)
        .toLowerCase()
        .replace(/[\s-]+/g, "_")
        .trim()
    ] = value === null || value === undefined ? "" : value;
  return row;
}

function isEmails(rows) {
  return rows.length > 0 && "subject" in rows[0];
}

// The emails in a CSV or JSON file, or null when it holds something else
function rowsOf(name, text) {
  text = String(text).replace(/^\uFEFF/, "");
  if (/\.csv$/i.test(name)) {
    let rows;
    try {
      rows = parseCSV(text).map(normalize);
    } catch (e) {
      return null;
    }
    return isEmails(rows) ? rows : null;
  }
  if (/\.json$/i.test(name)) {
    let json;
    try {
      json = JSON.parse(text);
    } catch (e) {
      return null;
    }
    const list = Array.isArray(json)
      ? json
      : json && Array.isArray(json.results)
        ? json.results
        : json && Array.isArray(json.emails)
          ? json.emails
          : null;
    if (!list) return null;
    const rows = list.filter((row) => row && typeof row === "object");
    return isEmails(rows.map(normalize)) ? rows.map(normalize) : null;
  }
  return null;
}

// A file's name without its folders or extension
function baseName(path) {
  return path
    .split("/")
    .pop()
    .replace(/\.(md|markdown|txt|html)$/i, "");
}

// Buttondown's own template tags ({{ subscribe_form }}, {% if ... %}) mean
// nothing on a blog, and a post shows them as written
function untemplate(text) {
  return String(text || "")
    .replace(/\{%-?[\s\S]*?-?%\}/g, "")
    .replace(/\{\{-?[\s\S]*?-?\}\}/g, "");
}

// Whether an email's body has a {% if %} block (one for premium subscribers
// alone, say), which a blog can't show to some readers and not others
function conditional(text) {
  return /\{%-?\s*(if|unless)\b/.test(String(text || ""));
}

function entry(row, body) {
  const title = String(row.subject || "").trim();
  const slug = String(row.slug || "").trim();
  const raw = body !== undefined ? body : row.body;
  const text = untemplate(raw);
  const html = markdownToHTML(text);
  if (!title && !html.trim()) return null;

  // Only a publish date says the email was sent; the date it was created
  // only dates a draft
  const published = time(row.publish_date);
  const date = published || time(row.creation_date);
  const type = String(row.email_type || "public")
    .trim()
    .toLowerCase();
  const status = String(row.status || "")
    .trim()
    .toLowerCase();

  return {
    title,
    slug: title ? slug || undefined : nameOf(text, slug || "untitled"),
    html,
    // An email with a conditional block is kept as a draft: stripping the
    // tags would publish every branch, the subscribers-only ones included
    draft:
      !published ||
      conditional(raw) ||
      (type !== "" && type !== "public") ||
      (status !== "" && status !== "sent" && status !== "imported"),
    // The address the email has in the newsletter's archive, which a later
    // import of a newer export finds to skip the posts that are already there
    permalink: slug ? "/" + slug : undefined,
    summary: String(row.description || "")
      .replace(/\s+/g, " ")
      .trim(),
    tags: Array.isArray(row.tags)
      ? tags(JSON.stringify(row.tags.map((tag) => tag && (tag.name || tag))))
      : tags(row.tags),
    dateStamp: date,
    created: date,
    updated: date,
    metadata: {},
  };
}

// The entries in an export's files (a Map of path to contents)
function entries(files) {
  let rows = null;
  const paths = [...files.keys()].sort(
    // emails.csv before any other CSV or JSON in the archive
    (a, b) =>
      Number(!/(^|\/)emails\.(csv|json)$/i.test(a)) -
        Number(!/(^|\/)emails\.(csv|json)$/i.test(b)) || a.localeCompare(b)
  );
  for (const path of paths) {
    rows = rowsOf(path, files.get(path));
    if (rows) break;
  }
  if (!rows)
    throw new Error(
      "This doesn't look like a Buttondown export: it has no CSV of emails with a subject column. Upload the .zip file from the Emails page's Export."
    );

  const bodies = new Map();
  for (const path of files.keys())
    if (/\.(md|markdown|txt|html)$/i.test(path) && !path.endsWith("/"))
      bodies.set(baseName(path), String(files.get(path)));

  // An email whose body isn't in the export is left out rather than written
  // as a title alone, and an export without any bodies (the CSV uploaded on
  // its own) is refused
  const found = [];
  for (const row of rows) {
    const key = ["slug", "id", "secondary_id"]
      .map((name) => String(row[name] || "").trim())
      .find((value) => value && bodies.has(value));
    const body = key ? bodies.get(key) : row.body;
    if (typeof body !== "string" || !body.trim()) continue;
    found.push(entry(row, body));
  }
  if (rows.length && !found.length)
    throw new Error(
      "This Buttondown export has no email bodies: the CSV lists the emails, and their writing is in the Markdown files beside it. Upload the whole .zip file from the Emails page's Export."
    );
  return found.filter(Boolean);
}

module.exports = { entries, entry, rowsOf, untemplate };
