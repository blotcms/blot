const parseCSV = require("dashboard/site/import/helper/csv");
const markdownToHTML = require("dashboard/site/import/helper/markdown_to_html");

// Bear Blog's export (a blog's Settings, "Export blog data as CSV") is
// one row per post and page, from the Post model's fields (export-csv in
// blogs/views/dashboard.py, blogs/utils/csv.py), with underscores in the
// column names written as spaces:
//
//   uid, title, slug, alias, published date, all tags, publish, discoverable,
//   is page, content, canonical url, meta description, meta image, lang,
//   class name, first published at
//
// Older exports have the same columns under their older names ("make
// discoverable") and a few others (id, blog, last modified), so the columns
// are found by name. Booleans are Python's "True" and "False", dates are
// Python's ("2024-03-01 12:00:00+00:00"), all tags is a JSON list, and content
// is Markdown. The alias (another address the post answers to), canonical URL,
// language, class name and discoverable flag are not read.

const NAME_WORDS = 6;

// A row's columns by their names as Bear Blog writes them
function normalize(record) {
  const row = {};
  for (const [name, value] of Object.entries(record))
    row[
      name
        .toLowerCase()
        .replace(/[_\s]+/g, " ")
        .trim()
    ] = value;
  return row;
}

function rows(csv) {
  const records = parseCSV(csv).map(normalize);
  if (!records.length || !("slug" in records[0]) || !("content" in records[0]))
    throw new Error(
      "This doesn't look like a Bear Blog export: it has no slug and content columns."
    );
  return records;
}

function isTrue(value) {
  return /^(true|1|yes)$/i.test(String(value || "").trim());
}

function time(value) {
  value = String(value || "").trim();
  if (!value) return undefined;
  // "2024-03-01 12:00:00.5+00:00" is ISO 8601 with a space for the T, and
  // without a zone it is UTC
  value = value.replace(/^(\d{4}-\d\d-\d\d) /, "$1T");
  if (/T\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(value)) value += "Z";
  const ms = new Date(value).valueOf();
  return Number.isFinite(ms) ? ms : undefined;
}

// all tags is JSON ('["a", "b"]'), or something like it
function tags(value) {
  value = String(value || "").trim();
  if (!value) return [];
  let list;
  try {
    list = JSON.parse(value);
  } catch (e) {
    list = value
      .replace(/^\[|\]$/g, "")
      .split(",")
      .map((tag) => tag.trim().replace(/^['"]|['"]$/g, ""));
  }
  if (!Array.isArray(list)) return [];
  return [
    ...new Set(
      list
        .filter((tag) => typeof tag === "string")
        .map((tag) => tag.trim())
        .filter(Boolean)
    ),
  ];
}

// A post with no title is named after its first few words
function nameOf(content, fallback) {
  const words = content
    .replace(/https?:\/\/\S+/g, " ")
    .match(/[\p{L}\p{N}][\p{L}\p{N}'’]*/gu);
  return words ? words.slice(0, NAME_WORDS).join(" ") : fallback;
}

function entry(row) {
  const title = (row.title || "").trim();
  const slug = (row.slug || "").trim();
  const content = row.content || "";
  const html = markdownToHTML(content);
  if (!title && !html.trim()) return null;

  const date = time(row["published date"]) || time(row["first published at"]);
  const image = (row["meta image"] || "").trim();

  return {
    title,
    slug: title ? slug || undefined : nameOf(content, slug || "untitled"),
    html,
    page: isTrue(row["is page"]),
    // A post or page that isn't published is a draft, whatever its date
    draft: !isTrue(row.publish),
    // The address the post has on the blog, which a later import of a newer
    // export finds to skip the posts that are already there
    permalink: slug ? "/" + slug : undefined,
    summary: (row["meta description"] || "").replace(/\s+/g, " ").trim(),
    tags: tags(row["all tags"]),
    dateStamp: date,
    created: date,
    updated: date,
    metadata: /^https?:\/\//i.test(image) ? { thumbnail: image } : {},
  };
}

module.exports = { rows, entry, tags, time, nameOf };
