const metadataCaseInsensitive = require("../../helper/metadataCaseInsensitive");

// Whether the author chose the entry's URL with Permalink, Link or URL
// metadata, as opposed to Blot picking one from the blog's permalink format,
// the entry's title or its file name. A URL the author chose may match a
// template view (this is how `Link: /` replaces the index page); one Blot
// picks never takes a view's URL (see _setUrl.js).
module.exports = function hasURLMetadata(entry) {
  const metadata = metadataCaseInsensitive((entry && entry.metadata) || {});

  return !!(metadata.permalink || metadata.link || metadata.url);
};
