const parseCSV = require("dashboard/site/import/helper/csv");

// A Substack export (Settings → Exports → New export) is a zip with
// posts.csv, one row per post:
//
//   post_id,post_date,is_published,email_sent_at,inbox_sent_at,type,audience,
//   title,subtitle,podcast_url
//
// and each post's body at posts/<post_id>.html. The post_id is "<number>.<slug>"
// and the post's address on Substack is /p/<slug>. The archive also holds the
// subscriber list and per-post open and delivery logs, which are never read.

const POSTS_CSV = "posts.csv";

function time(value) {
  if (!value) return undefined;
  const ms = new Date(value).valueOf();
  return Number.isFinite(ms) ? ms : undefined;
}

function escapeAttribute(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;");
}

// The rows of posts.csv that have a body to import, with where the body is
function rows(csv) {
  const records = parseCSV(csv);
  if (!records.length || !("post_id" in records[0]))
    throw new Error(
      "This doesn't look like a Substack export: its posts.csv has no post_id column."
    );

  return records
    .filter((row) => /^\d+\.\S+$/.test(row.post_id || ""))
    .map((row) =>
      Object.assign({ file: "posts/" + row.post_id + ".html" }, row)
    );
}

// One row and its body as an entry
function entry(row, html) {
  const slug = row.post_id.slice(row.post_id.indexOf(".") + 1);
  const date =
    time(row.post_date) || time(row.email_sent_at) || time(row.inbox_sent_at);

  if (row.type === "podcast" && /^https?:\/\//i.test(row.podcast_url || ""))
    html =
      `<p><audio controls src="${escapeAttribute(row.podcast_url)}"></audio></p>\n` +
      html;

  const metadata = {};
  // Posts only paying subscribers could read: Blot publishes them to everyone
  // unless the person who imports them chooses otherwise
  if (row.audience && row.audience !== "everyone")
    metadata.audience = row.audience;

  return {
    id: row.post_id,
    title: row.title || "",
    slug,
    html,
    page: row.type === "page",
    draft: String(row.is_published).toLowerCase() !== "true",
    permalink: "/p/" + slug,
    summary: (row.subtitle || "").replace(/\s+/g, " ").trim(),
    tags: [],
    dateStamp: date,
    created: date,
    updated: date,
    metadata,
  };
}

module.exports = { POSTS_CSV, rows, entry };
