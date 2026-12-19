// Don't zoom images smaller than this
const MIN_WIDTH = 320;
const Url = require("url");
const fs = require("fs");
const Transformer = require("../../../helper/transformer");
const isURL = require("../../../helper/transformer/isURL");
const sandbox = require("../../../sandbox");
const { isRetina } = require("../image");

// Sandbox errors that a retry would repeat: the file is too big or is not an
// image. Busy, timeout and the like are left to be tried again on the next build.
const PERMANENT = ["SANDBOX_INPUT_TOO_LARGE", "SANDBOX_FAILED"];

// Marks the images Zoomer can enlarge. This runs for every blog, whatever its
// settings: the mark does nothing on its own, and whether a page loads the
// zoom script is up to its template (blog/render/retrieve/helpers/
// templatePlugins.js), which can differ between a blog's templates and its
// previews.
async function render($, options) {
  await declareWidths($, options || {});

  $("img").each(function () {
    if (zoomable($, this)) $(this).attr("data-action", "zoom");
  });
}

// The Cache plugin declares each image's width, but a blog can switch it off,
// and then nothing would be wide enough to zoom. For an image in the blog's
// folder without a width, read its dimensions (the header only, in the
// sandbox, remembered by the file's hash) and note the width as data-width,
// which zoomable accepts. The image's own width and height are left alone, so
// the layout does not change. Remote images are never fetched.
async function declareWidths($, options) {
  const blogID = options.blogID;
  if (!blogID) return;

  const imgs = [];

  $("img").each(function () {
    const src = $(this).attr("src");

    if (!src || $(this).attr("width") || $(this).attr("data-width")) return;
    if (isURL(src) || src.indexOf("data:") === 0) return;
    if (!lacksZoomQuery(src) || $(this).parents("a").length) return;

    imgs.push({ el: this, path: Url.parse(src).pathname });
  });

  if (!imgs.length) return;

  const cache = new Transformer(blogID, "image-dimensions");
  const widths = Object.create(null);

  for (const { el, path } of imgs) {
    if (!path) continue;

    if (!(path in widths)) {
      try {
        // The transformer caches objects only, so the width is wrapped. A
        // width of 0 is remembered for a file that can never be read, so it
        // does not start a jail on every rebuild.
        const result = await cache.lookup(path, async function (file) {
          try {
            const { meta } = await sandbox.run("metadata", {}, { path: file });
            // A sideways photo (EXIF orientation 5 to 8) is shown turned
            return {
              width: (meta.orientation >= 5 ? meta.height : meta.width) || 0,
            };
          } catch (err) {
            // No code: not run in the jail, and sharp refused the file
            if (!err.code || PERMANENT.includes(err.code)) return { width: 0 };
            throw err;
          }
        });
        widths[path] = result && result.width;
      } catch (e) {
        // Missing, not an image or unreadable: left as it was
        widths[path] = null;
      }
    }

    let width = widths[path];
    if (!width) continue;

    // As the Cache plugin does: a retina image is shown at half its size
    if ($(el).attr("data-2x") || isRetina($(el).attr("src"))) width /= 2;

    $(el).attr("data-width", width);
  }
}

// Whether an <img> should be marked for zoom
function zoomable($, img) {
  try {
    // Ignore img inside links
    if ($(img).parents("a").length) return false;

    const src = $(img).attr("src");
    let width;

    width = $(img).attr("width") || $(img).attr("data-width");
    width = parseFloat(width);

    // Don't zoom images if they're tiny
    return !!(lacksZoomQuery(src) && width && width > MIN_WIDTH);
  } catch (e) {
    return false;
  }
}

function lacksZoomQuery(src) {
  if (src.indexOf("?") === -1) return true;

  const parsed = Url.parse(src);

  if (parsed && parsed.query && parsed.query.indexOf("zoom=false") > -1)
    return false;

  return true;
}

// The zoom script comes from the zoom-vanilla.js npm package (a dependency-free
// port of fat's zoom.js using the same data-action="zoom" and .zoom-* classes).
// It binds to document.body as soon as it runs, so defer it until the DOM is
// ready in case a template loads plugin JS in <head>. The sourceMappingURL
// comment is dropped since the map isn't served.
function publicJS() {
  const source = fs
    .readFileSync(require.resolve("zoom-vanilla.js"), "utf8")
    .replace(/^\/\/# sourceMappingURL=.*$/m, "");

  return (
    ";(function () {\n" +
    "var run = function () {\n" +
    source +
    "\n};\n" +
    "if (document.body) run();\n" +
    'else document.addEventListener("DOMContentLoaded", run);\n' +
    "})();\n"
  );
}

module.exports = {
  render,
  zoomable,
  // Templates turn zoom on or off with their image_zoom local, not the site
  // settings (#3351): every post is marked when it is built, and the page
  // loads Zoomer only if its template says so (blog/render/retrieve/helpers/
  // templatePlugins.js)
  setByTemplate: true,
  publicJS: publicJS(),
  isDefault: false,
  category: "images",
  title: "Zoomer",
  description:
    "Enable zoom on large images in templates without their own Zoom images setting",
};
