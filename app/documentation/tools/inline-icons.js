const fs = require("fs-extra");
const { join } = require("path");

// The sync clients' logos (views/images/sync) appear on the homepage, the
// documentation and the sync guides, each its own request. The small ones
// go into the page instead, as data: URIs on the same <img>, so they draw
// exactly as before. google-drive.svg (38 KB) is left as a file.
const VIEWS = join(__dirname, "../../views");
const ICON = /^\{\{#cdn\}\}(\/images\/sync\/[\w-]+\.svg)\{\{\/cdn\}\}$/;
const MAX_BYTES = 2048;

const cache = new Map();

function dataURI(path) {
  if (cache.has(path)) return cache.get(path);

  let uri = null;

  try {
    const svg = fs
      .readFileSync(join(VIEWS, path), "utf8")
      .replace(/<\?xml[^>]*\?>/, "")
      // Comments out, then any stray marker left over, so a removal can't
      // join two halves into a new one
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<!--|-->/g, "")
      .replace(/>\s+</g, "><")
      .trim();

    if (Buffer.byteLength(svg) <= MAX_BYTES)
      uri =
        "data:image/svg+xml," +
        // Only what a URI can't hold as it is; quotes stay, as the
        // attribute is written with double quotes and the SVG's with single
        svg
          .replace(/"/g, "'")
          .replace(/%/g, "%25")
          .replace(/#/g, "%23")
          .replace(/</g, "%3C")
          .replace(/>/g, "%3E")
          .replace(/\s+/g, " ");
  } catch (e) {
    uri = null;
  }

  cache.set(path, uri);
  return uri;
}

module.exports = ($) => {
  $("img[src]").each(function () {
    const match = ICON.exec($(this).attr("src"));
    if (!match) return;
    const uri = dataURI(match[1]);
    if (uri) $(this).attr("src", uri);
  });
};
