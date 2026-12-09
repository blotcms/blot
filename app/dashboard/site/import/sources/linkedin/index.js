const fs = require("fs-extra");
const { basename } = require("path");
const readZip = require("dashboard/site/import/helper/read_zip");
const htmlAssets = require("dashboard/site/import/helper/html_assets");
const importEntries = require("dashboard/site/import/helper/import_entries");
const lifecycle = require("dashboard/site/import/lifecycle");

// LinkedIn's data export (Settings → Data privacy → Get a copy of your data)
// is a zip of mostly CSV files (connections, messages, profile and so on),
// which are never opened. The articles you wrote on LinkedIn are in
// Articles/Articles/, one HTML file each, named after when LinkedIn created
// it and its title:
//
//   2024-06-22 10:12:21.0-My article.html
//
// Each file is a small page: a <title>, an h1 linking to the article's
// address on LinkedIn, a "Created on 2024-06-22 10:12" line, a "Published on
// ..." line (a draft has none) and the article's HTML, whose images are on
// media.licdn.com. Only the files under Articles/ are read from the archive
// (see the "under" option of helper/read_zip.js), and the sandbox's
// "linkedin-article" reader takes each page apart.

const FOLDER = "Articles/";
const ARTICLE = /\.html?$/i;
const STAMP = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})(?:\.\d+)?-(.*)$/;

// What the file's name says: when LinkedIn created the article (UTC) and the
// title it was named after
function fromName(path) {
  const name = basename(path).replace(ARTICLE, "");
  const stamp = STAMP.exec(name);
  if (!stamp) return { title: name };
  return { created: stamp[1], title: stamp[2] };
}

// "2024-06-22 10:12" or "2024-06-22 10:12:21" as milliseconds, read as UTC
function time(value) {
  if (!value) return undefined;
  const ms = Date.parse(
    value.replace(" ", "T") + (value.length > 10 ? "Z" : "")
  );
  return Number.isFinite(ms) ? ms : undefined;
}

// The last part of the article's address on LinkedIn
// (https://www.linkedin.com/pulse/my-article-ada-lovelace-1a2b3c/)
function permalink(canonical) {
  try {
    const url = new URL(canonical);
    if (!/(^|\.)linkedin\.com$/i.test(url.hostname)) return undefined;
    const parts = url.pathname.split("/").filter(Boolean);
    return parts.length ? "/" + parts[parts.length - 1] : undefined;
  } catch (e) {
    return undefined;
  }
}

async function toEntry(path, page) {
  const { fields, html } = await htmlAssets.read("linkedin-article", page);
  const name = fromName(path);
  const published = time(fields.published);
  const date = published || time(fields.created) || time(name.created);

  return {
    title: fields.title || name.title,
    slug: name.title,
    html,
    page: false,
    draft: !published,
    permalink: fields.canonical ? permalink(fields.canonical) : undefined,
    tags: [],
    dateStamp: date,
    created: time(fields.created) || time(name.created) || date,
    updated: date,
    metadata: {},
  };
}

async function main(sourceFile, outputDirectory, status) {
  await fs.emptyDir(outputDirectory);
  status("Reading LinkedIn export");

  const files = await readZip(sourceFile, { under: FOLDER });
  const articles = [...files.keys()]
    .filter((path) => ARTICLE.test(path))
    .sort();

  if (!articles.length)
    throw new Error(
      "This zip has no articles. Upload the .zip file LinkedIn sent you, without unzipping it. Only articles you wrote on LinkedIn are imported, not your posts."
    );

  const entries = [];
  for (let index = 0; index < articles.length; index++) {
    lifecycle.check();
    status(`Reading article ${index + 1} of ${articles.length}`);
    let entry;
    try {
      entry = await toEntry(
        articles[index],
        files.get(articles[index]).toString("utf8")
      );
    } catch (error) {
      // One page too big for the sandbox to read is skipped, as an article
      // that fails later is
      if (lifecycle.current() && lifecycle.current().signal.aborted)
        throw error;
      console.error("Import: skipped", articles[index], error.message);
      continue;
    }
    if (entry.html.trim()) entries.push(entry);
  }

  if (!entries.length)
    throw new Error("No articles found in this LinkedIn export.");

  return importEntries(entries, outputDirectory, status);
}

module.exports = main;
module.exports.fromName = fromName;
module.exports.permalink = permalink;
