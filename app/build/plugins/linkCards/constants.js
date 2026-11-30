// Where a card's preview image and icon are kept in the blog's assets. The
// sweep of generated files (storage/sweep) removes the ones no entry links.
const ASSET_DIRECTORY = "_link_cards";

// The box a preview image is shrunk to fit inside, which covers the large
// layout's 600px at most screens' density and the compact layout's 96px
// thumbnail at any, and the same for an icon, shown at 16px
const IMAGE_MAX = 640;
const ICON_MAX = 64;

const DEFAULT_LAYOUT = "compact";
const VALID_LAYOUTS = new Set(["compact", "large"]);

// How long a page is given, its redirects included
const REQUEST_TIMEOUT = 10 * 1000;

// A link whose page can't be read (site down, an error status, refused by the
// sandbox) is remembered for this long and shown as a hostname-only card, so
// every rebuild doesn't fetch it again. See loader.js.
const NEGATIVE_CACHE_TTL = 6 * 60 * 60; // seconds

// A page that could be read is fetched again after this long, so a changed
// title, image or icon shows up in time
const POSITIVE_CACHE_TTL = 7 * 24 * 60 * 60; // seconds

// The most links one entry turns into cards, and how many are fetched at once,
// so a post full of dead links can't hold the build up for long
const MAX_CARDS_PER_ENTRY = 25;
const FETCH_CONCURRENCY = 4;

module.exports = {
  ASSET_DIRECTORY,
  IMAGE_MAX,
  ICON_MAX,
  DEFAULT_LAYOUT,
  VALID_LAYOUTS,
  REQUEST_TIMEOUT,
  NEGATIVE_CACHE_TTL,
  POSITIVE_CACHE_TTL,
  MAX_CARDS_PER_ENTRY,
  FETCH_CONCURRENCY,
};
