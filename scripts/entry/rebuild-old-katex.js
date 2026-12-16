// Rebuilds entries whose math was rendered before KaTeX prefixed its class
// names (class="base" and "strut" rather than "katex-base"), so the CSS that
// still styles the old names (legacyRules in build/plugins/katex/build-css.js)
// can go. Each entry is rebuilt from the blog's folder under its sync lock,
// as a sync would; nothing is written to the folder.
//
// Safe to stop and re-run: an entry once rebuilt has the new names and is not
// found again. A blog that is syncing is skipped and listed, for a re-run.
//
// Usage:
//   node scripts/entry/rebuild-old-katex.js [blog-identifier] [--apply]
//
// Without --apply it only lists the affected blogs and how many entries each
// has.
const APPLY = process.argv.indexOf("--apply") > -1;
process.argv = process.argv.filter((arg) => arg !== "--apply");

const eachBlogOrOneBlog = require("../each/eachBlogOrOneBlog");
const Blog = require("../../app/models/blog");
const Entries = require("../../app/models/entries");
const Entry = require("../../app/models/entry");
const establishSyncLock = require("../../app/sync/establishSyncLock");
const rebuildEntry = require("../../app/sync/update/rebuildEntry");

const OLD = /class="(?:base|strut)"/;

function hasOldKatex(html) {
  return (
    typeof html === "string" &&
    html.indexOf('class="katex"') > -1 &&
    OLD.test(html)
  );
}

async function pathsFor(blogID) {
  const paths = [];

  await Entries.each(blogID, async function (entry) {
    if (!entry.deleted && hasOldKatex(entry.html)) paths.push(entry.path);
    await new Promise((resolve) => setImmediate(resolve));
  });

  return paths;
}

const totals = { blogs: 0, entries: 0, rebuilt: 0, failed: 0, skipped: [] };

async function processBlog(blog) {
  const paths = await pathsFor(blog.id);

  if (!paths.length) return;

  totals.blogs++;
  totals.entries += paths.length;
  console.log(blog.id, blog.handle, paths.length, "entries");

  if (!APPLY) return;

  let lock;

  try {
    lock = await establishSyncLock(blog.id);
  } catch (err) {
    console.log(blog.id, "syncing, skipped:", err.message);
    totals.skipped.push(blog.id);
    return;
  }

  let rebuilt = 0;

  try {
    for (const path of paths) {
      // Read again under the lock: a sync may have rebuilt or removed it
      const entry = await Entry.get(blog.id, path).catch(() => undefined);

      if (!entry || entry.deleted || !hasOldKatex(entry.html)) continue;

      try {
        await rebuildEntry(blog, entry);
        rebuilt++;
      } catch (err) {
        totals.failed++;
        console.log(blog.id, "failed to rebuild", path, err.message);
      }
    }
  } finally {
    await lock.done();
  }

  totals.rebuilt += rebuilt;

  // Render caches are keyed on cacheID, as at the end of a sync
  if (rebuilt) await Blog.set(blog.id, { cacheID: Date.now() });
}

if (require.main === module) {
  eachBlogOrOneBlog(processBlog).then(
    () => {
      console.log(
        APPLY ? "Rebuilt:" : "Dry run (pass --apply to rebuild):",
        JSON.stringify(totals)
      );
      process.exit(0);
    },
    (err) => {
      console.error(err);
      process.exit(1);
    }
  );
}

module.exports = { hasOldKatex, processBlog };
