// Writes the smaller WebP copies (480px and 960px wide) beside each existing
// Discover photo's JPEG, which posts added since they were introduced get
// when they're added (models/discover/photos.js), and records their widths
// on the post so its card serves them through a srcset.
//
//   node scripts/discover/photo-sizes.js [--apply]
//
// Without --apply it only counts the photos it would size. Safe to rerun: a
// photo that already lists its widths is left as it is, so after an
// interruption run it again. A photo whose JPEG is missing is listed and
// skipped; its card keeps showing it as before.

const client = require("../../app/models/client");
const assets = require("../../app/storage/assets");
const key = require("../../app/models/discover/key");
const photos = require("../../app/models/discover/photos");

async function main(apply) {
  const totals = { posts: 0, sized: 0, already: 0, missing: 0 };
  const ids = await client.zRange(key.posts(), 0, -1);

  for (const id of ids) {
    const hash = await client.hGetAll(key.post(id));
    if (!hash || !hash.blogID || !hash.photos) continue;

    let saved;
    try {
      saved = JSON.parse(hash.photos);
    } catch (err) {
      continue;
    }
    if (!Array.isArray(saved)) continue;

    let changed = false;

    for (const photo of saved) {
      if (!photo || typeof photo.path !== "string") continue;
      if (Array.isArray(photo.widths)) {
        totals.already++;
        continue;
      }

      let jpeg;
      try {
        jpeg = await assets.read(hash.blogID, photo.path);
      } catch (err) {
        console.log("Missing:", hash.blogID, photo.path);
        totals.missing++;
        continue;
      }

      totals.sized++;
      if (!apply) continue;

      photo.widths = await photos.writeSizes(
        hash.blogID,
        photo.path,
        jpeg,
        photo.width
      );
      changed = true;
    }

    if (changed) {
      await client.hSet(key.post(id), "photos", JSON.stringify(saved));
      totals.posts++;
    }
  }

  console.log(
    apply ? "Sized" : "Would size",
    totals.sized,
    "photos;",
    totals.already,
    "already sized,",
    totals.missing,
    "missing" + (apply ? "; updated " + totals.posts + " posts" : "")
  );
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const unknown = args.filter((arg) => arg !== "--apply");

  if (unknown.length) {
    console.error("Usage: node scripts/discover/photo-sizes.js [--apply]");
    process.exit(2);
  }

  main(args.includes("--apply"))
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = main;
