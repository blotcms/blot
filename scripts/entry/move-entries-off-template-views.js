// Moves posts and pages off URLs where their blog's template has a view.
//
// A template view at exactly a URL (e.g. /writing, /archives) now beats an
// entry whose URL Blot picked from its title, file name or the permalink
// format; only a URL the author chose with Link, Permalink or URL metadata
// still beats the view. Entries saved before that change can sit on such a
// URL, and the blog route now serves the view there, hiding the entry. This
// saves each one again, so it picks a URL of its own (e.g. /writing-2). Its
// old URL stays with it, so the view is served there rather than a redirect.
//
// Safe to re-run: an entry it moved no longer matches. A blog whose template
// changes during the run is picked up by the next run.
//
// Dry run by default. Pass --apply to write.
// Usage: node scripts/entry/move-entries-off-template-views.js [blog-identifier] [--apply]

const Blog = require("models/blog");
const Entries = require("models/entries");
const Entry = require("models/entry");
const Template = require("models/template");
const hasURLMetadata = require("models/entry/hasURLMetadata");
const getBlog = require("../get/blog");

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const identifier = args.find((arg) => !arg.startsWith("--"));

const totals = { blogs: 0, entries: 0, hidden: 0, moved: 0 };
let failed = 0;

// The entries of a blog that sit on a URL Blot picked, where the template
// has a view at exactly that URL
async function hiddenEntries(blog) {
  const entries = [];

  await Entries.each(blog.id, async (entry) => {
    totals.entries++;
    if (entry.deleted || entry.draft || !entry.url) return;
    if (hasURLMetadata(entry)) return;
    // Only what is needed below: a whole entry holds its HTML, and a large
    // blog's would not fit in a script's heap
    entries.push({ url: entry.url, path: entry.path });
  });

  if (!entries.length) return [];

  // One round trip for the whole blog finds the entries whose URL any view
  // matches; only those are checked one by one for a view at exactly it
  const viewNames = await Template.getViewsByURLs(
    blog.template,
    entries.map((entry) => entry.url)
  );

  const hidden = [];

  for (let i = 0; i < entries.length; i++) {
    if (!viewNames[i]) continue;
    if (await Template.hasExactView(blog.template, entries[i].url))
      hidden.push(entries[i]);
  }

  return hidden;
}

async function processBlog(blog) {
  if (!blog.template) return;

  totals.blogs++;

  const hidden = await hiddenEntries(blog);

  if (!hidden.length) return;

  totals.hidden += hidden.length;

  for (const entry of hidden) {
    if (!apply) {
      console.log(`${blog.handle} ${blog.id}: ${entry.url} ${entry.path}`);
      continue;
    }

    // Saving with no updates runs URL assignment again, which now skips
    // the view's URL
    await Entry.set(blog.id, entry.path, {});

    const saved = await Entry.get(blog.id, entry.path);
    const url = saved && saved.url;

    if (url && url !== entry.url) totals.moved++;

    console.log(
      `${blog.handle} ${blog.id}: ${entry.url} -> ${url || "(none)"} ${entry.path}`
    );
  }

  if (apply) await Blog.bumpCacheID(blog.id);
}

async function blogIDs() {
  if (!identifier) return Blog.getAllIDs();

  const { blog } = await getBlog(identifier);

  if (!blog) throw new Error("No blog: " + identifier);

  return [blog.id];
}

async function main() {
  console.log(apply ? "Moving entries" : "Dry run (pass --apply to write)");

  for (const blogID of await blogIDs()) {
    const blog = await Blog.get({ id: blogID });

    if (!blog) continue;

    try {
      await processBlog(blog);
    } catch (err) {
      failed++;
      console.error(`${blog.handle} ${blog.id}: failed:`, err.message || err);
    }
  }

  console.log(
    `Blogs with a template: ${totals.blogs}. Entries: ${totals.entries}.`,
    `On a template view's URL: ${totals.hidden}.`,
    apply ? `Moved: ${totals.moved}.` : "",
    failed ? `Failed blogs: ${failed}.` : ""
  );
}

main()
  .then(() => process.exit(failed ? 1 : 0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
