// Deletes the old Zoomer site setting, plugins.zoom, from every blog (#3351).
//
// Templates alone decide image zoom now (their image_zoom local), and nothing
// reads a blog's plugins.zoom, so removing it changes no page. New blogs no
// longer get one (build/plugins skips setByTemplate plugins in the defaults).
//
// Only the plugins field of each blog's hash is written, straight to Redis:
// Blog.set would bump every blog's cacheID, purge its proxy cache and rebuild
// its template's CDN manifest, all for pages that don't change.
//
// Safe to stop and re-run: a blog with no plugins.zoom is skipped.
//
// Dry run by default. Pass --apply to write.
// Usage: node scripts/blog/remove-zoom-setting.js [--apply]

const client = require("../../app/models/client");
const key = require("../../app/models/blog/key");
const Blog = require("../../app/models/blog");

const apply = process.argv.includes("--apply");

const totals = { seen: 0, none: 0, unreadable: 0, toRemove: 0, removed: 0 };

async function main() {
  const blogIDs = (await Blog.getAllIDs()) || [];
  blogIDs.sort();

  for (const blogID of blogIDs) {
    totals.seen++;

    const raw = await client.hGet(key.info(blogID), "plugins");
    let plugins;

    try {
      plugins = JSON.parse(raw);
    } catch (e) {
      plugins = null;
    }

    if (!plugins || typeof plugins !== "object") {
      if (raw) {
        totals.unreadable++;
        console.log("Unreadable plugins field:", blogID);
      } else totals.none++;
      continue;
    }

    if (!Object.prototype.hasOwnProperty.call(plugins, "zoom")) {
      totals.none++;
      continue;
    }

    totals.toRemove++;
    if (!apply) continue;

    delete plugins.zoom;
    await client.hSet(key.info(blogID), "plugins", JSON.stringify(plugins));
    totals.removed++;
  }

  console.log(apply ? "Applied." : "Dry run. Pass --apply to write.");
  console.log(totals);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
