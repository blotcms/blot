const cache = require("./cache");
const { fetchPage } = require("./remote");
const { fromExtracted, fallbackMetadata } = require("./metadata");
const { storeImage, stillStored } = require("./images");
const {
  IMAGE_MAX,
  ICON_MAX,
  NEGATIVE_CACHE_TTL,
  POSITIVE_CACHE_TTL,
} = require("./constants");

// What the card for href shows: { title, description, siteName, image, icon },
// where image and icon are { path, width, height } in the blog's assets, or
// null; or null when there is nothing to show, and the link stays a link. A
// link whose page can't be read is not fetched again until NEGATIVE_CACHE_TTL
// has passed.
async function loadMetadata(href, blogID) {
  const cached = await cache.read(blogID, href);

  if (cached && cached.fallback) return fallbackMetadata(href);

  if (cached) {
    // The sweep of generated files may have removed an image since, if every
    // entry that linked it went: make it again. Only an image an earlier build
    // stored is checked, so one that couldn't be fetched or decoded is not
    // tried again on every build, only once the record has expired.
    let changed = false;
    for (const [field, remote, max] of [
      ["image", "remoteImage", IMAGE_MAX],
      ["icon", "remoteIcon", ICON_MAX],
    ]) {
      if (!cached[field] || !cached[remote]) continue;
      if (await stillStored(blogID, cached[field])) continue;
      cached[field] = await storeImage(blogID, cached[remote], max);
      changed = true;
    }
    if (changed) await cache.update(blogID, href, cached);
    return cached;
  }

  const extracted = await fetchPage(href);
  const metadata = extracted && fromExtracted(href, extracted);

  if (!metadata) {
    await cache.write(blogID, href, { fallback: true }, NEGATIVE_CACHE_TTL);
    return fallbackMetadata(href);
  }

  const [image, icon] = await Promise.all([
    metadata.remoteImage
      ? storeImage(blogID, metadata.remoteImage, IMAGE_MAX)
      : null,
    metadata.remoteIcon
      ? storeImage(blogID, metadata.remoteIcon, ICON_MAX)
      : null,
  ]);

  metadata.image = image;
  metadata.icon = icon;

  await cache.write(blogID, href, metadata, POSITIVE_CACHE_TTL);
  return metadata;
}

module.exports = { loadMetadata };
