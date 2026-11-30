const fs = require("fs-extra");
const { basename } = require("path");
const readZip = require("dashboard/site/import/helper/read_zip");
const htmlAssets = require("dashboard/site/import/helper/html_assets");
const importEntries = require("dashboard/site/import/helper/import_entries");
const lifecycle = require("dashboard/site/import/lifecycle");

// A Medium export (Settings → Security and apps → Download your information)
// is a zip of HTML pages. Each post, draft and response is one page in posts/,
// named "2019-01-02_Title-1a2b3c4d5e6f.html" or "draft_Title-1a2b3c4d5e6f.html".
// The rest of the archive (profile, bookmarks, claps, sessions) is never used.

const POST = /(^|\/)posts\/([^/]+)\.html$/i;
const DATED = /^(\d{4}-\d{2}-\d{2})_(.+)$/;

// What the file's name says: the date Medium put on it, whether it is a
// draft, and its slug ("Title-1a2b3c4d5e6f")
function fromName(path) {
  const name = basename(path, ".html");
  const dated = DATED.exec(name);
  if (dated) return { date: dated[1], slug: dated[2], draft: false };
  if (name.startsWith("draft_"))
    return { slug: name.slice("draft_".length), draft: true };
  return { slug: name, draft: false };
}

// The last part of the post's address on Medium ("title-1a2b3c4d5e6f"),
// which is also its path on a publication's own domain
function permalink(canonical) {
  try {
    const parts = new URL(canonical).pathname.split("/").filter(Boolean);
    return parts.length ? "/" + parts[parts.length - 1] : undefined;
  } catch (e) {
    return undefined;
  }
}

function time(value) {
  if (!value) return undefined;
  const ms = new Date(value).valueOf();
  return Number.isFinite(ms) ? ms : undefined;
}

async function toEntry(path, page) {
  const { fields, html } = await htmlAssets.read("medium-post", page);
  const name = fromName(path);
  const date = time(fields.published) || time(name.date);
  const title =
    fields.title ||
    name.slug.replace(/-[0-9a-f]{8,16}$/i, "").replace(/-/g, " ");

  return {
    title,
    slug: name.slug,
    html,
    page: false,
    draft: name.draft || !fields.published,
    permalink: fields.canonical ? permalink(fields.canonical) : undefined,
    summary: fields.subtitle,
    tags: [],
    dateStamp: date,
    created: date,
    updated: date,
    metadata: {},
  };
}

async function main(sourceFile, outputDirectory, status) {
  await fs.emptyDir(outputDirectory);
  status("Reading Medium export");

  const files = await readZip(sourceFile);
  const posts = [...files.keys()].filter((path) => POST.test(path)).sort();

  if (!posts.length)
    throw new Error(
      "This zip has no posts folder. Upload the .zip file Medium emailed you, without unzipping it."
    );

  const entries = [];
  for (let index = 0; index < posts.length; index++) {
    lifecycle.check();
    status(`Reading post ${index + 1} of ${posts.length}`);
    let entry;
    try {
      entry = await toEntry(
        posts[index],
        files.get(posts[index]).toString("utf8")
      );
    } catch (error) {
      // One page too big for the sandbox to read is skipped, as a post that
      // fails later is
      if (lifecycle.current() && lifecycle.current().signal.aborted)
        throw error;
      console.error("Import: skipped", posts[index], error.message);
      continue;
    }
    // A page without a body (an empty draft) has nothing to import
    if (entry.html.trim()) entries.push(entry);
  }

  if (!entries.length) throw new Error("No posts found in this Medium export.");

  return importEntries(entries, outputDirectory, status);
}

module.exports = main;
module.exports.fromName = fromName;
module.exports.permalink = permalink;
