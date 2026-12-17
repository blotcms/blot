// Rebuilds entries whose links to files in the blog's folder were built
// before #2695, in the form %%BLOT_CDN%%/folder/v-<hash>/<blogID>/<path>.
// Built now, they link %%BLOT_CDN%%/<blogID>/folder/v-<hash>/<path>, which
// Bunny fetches from the storage bucket, instead of the old form, which only
// the app serves. Each entry is rebuilt from the blog's folder under its sync
// lock, as a sync would; nothing is written to the folder.
//
// Safe to stop and re-run: an entry once rebuilt has the new form and is not
// found again. A blog that is syncing, or disabled, is skipped and listed.
//
// Usage:
//   node scripts/entry/rebuild-old-folder-links.js [blog-identifier] [--apply]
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

const OLD = "%%BLOT_CDN%%/folder/v-";

function hasOldFolderLinks(entry) {
  return [entry.html, entry.body, entry.teaser, entry.teaserBody].some(
    (value) => typeof value === "string" && value.indexOf(OLD) > -1
  );
}

async function pathsFor(blogID) {
  const paths = [];

  await Entries.each(blogID, async function (entry) {
    if (!entry.deleted && hasOldFolderLinks(entry)) paths.push(entry.path);
    await new Promise((resolve) => setImmediate(resolve));
  });

  return paths;
}

const totals = { blogs: 0, entries: 0, rebuilt: 0, failed: 0, skipped: [] };

// A blog's own syncs wait while its lock is held, so it is taken for a
// batch of entries at a time rather than the whole blog
const BATCH = 25;

async function processBlog(blog) {
  const paths = await pathsFor(blog.id);

  if (!paths.length) return;

  totals.blogs++;
  totals.entries += paths.length;
  console.log(blog.id, blog.handle, paths.length, "entries");

  if (!APPLY) return;

  for (let i = 0; i < paths.length; i += BATCH) {
    let lock;

    try {
      lock = await establishSyncLock(blog.id);
    } catch (err) {
      console.log(blog.id, "syncing or disabled, skipped:", err.message);
      totals.skipped.push(blog.id);
      return;
    }

    let rebuilt = 0;

    try {
      for (const path of paths.slice(i, i + BATCH)) {
        // Read again under the lock: a sync may have rebuilt or removed it
        const entry = await Entry.get(blog.id, path).catch(() => undefined);

        if (!entry || entry.deleted || !hasOldFolderLinks(entry)) continue;

        try {
          await rebuildEntry(blog, entry);
          rebuilt++;
        } catch (err) {
          totals.failed++;
          console.log(blog.id, "failed to rebuild", path, err.message);
        }
      }
    } finally {
      totals.rebuilt += rebuilt;

      // Render caches are keyed on cacheID, as at the end of a sync. Bumped
      // even if releasing the lock fails: a re-run doesn't find entries
      // already rebuilt, so it would never bump it for them.
      try {
        await lock.done();
      } finally {
        if (rebuilt) await Blog.set(blog.id, { cacheID: Date.now() });
      }
    }
  }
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

module.exports = { hasOldFolderLinks, processBlog };
