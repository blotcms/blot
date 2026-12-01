const metadataCaseInsensitive = require("helper/metadataCaseInsensitive");

// Whether the author chose the entry's URL with Permalink, Link or URL
// metadata, as opposed to Blot picking one from the blog's permalink format,
// the entry's title or its file name. A URL the author chose beats a template
// view at the same URL (this is how `Link: /` replaces the index page); one
// Blot picked gives way to it.
module.exports = function hasURLMetadata(entry) {
  const metadata = metadataCaseInsensitive((entry && entry.metadata) || {});

  return !!(metadata.permalink || metadata.link || metadata.url);
};
