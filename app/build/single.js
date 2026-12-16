var debug = require("debug")("blot:build:single");
var Metadata = require("./metadata");
var Dependencies = require("./dependencies");
var Plugins = require("./plugins").convert;
var ensure = require("../helper/ensure");
var enabledConverters = require("./converters/enabled");
var cheerio = require("cheerio");
var wikilinks = require("./plugins/wikilinks");
var bakeHTML = require("./plugins/folderAssets").bakeHTML;
var metadataCaseInsensitive = require("../helper/metadataCaseInsensitive");
var isCameraDefault = require("./converters/img/markdown").isCameraDefault;

// Resolves to [html, metadata, stat, dependencies, extras].
// options.inFolderPost is set for each file of a folder post (multiple.js).
async function single(blog, path, options = {}) {
  ensure(blog, "object").and(path, "string");

  // No two converters take the same file extension
  var converter = enabledConverters(blog).find(function (converter) {
    return converter.is(path);
  });

  if (!converter) throw cannotConvert(path);

  var html, stat, extras;

  try {
    [html, stat, extras] = await converter.read(blog, path);
  } catch (err) {
    debug("Blog:", blog.id, path, "conversion error", err);
    throw err;
  }

  debug("Blog:", blog.id, path, "back from converter");

  var parsed, metadata, dependencies;

  // Some converters need to extract metadata before converting the body.
  // Use those original values directly instead of reparsing converted HTML.
  if (extras && extras.preExtractedMetadata) {
    metadata = extras.preExtractedMetadata;
  } else {
    // Now we extract any metadata from the file
    // This modifies the 'contents' if it succeeds
    parsed = Metadata(html);
    metadata = parsed.metadata;
    html = parsed.html;
  }

  // We have to compute the dependencies before
  // passing the contents to the plugins because
  // the image cache plugin replaces local URLs with
  // remove URLs and this will prevent the dependency
  // module from determining which other files in the blog's
  // folder this file depends on.
  parsed = Dependencies(path, html, metadata);
  dependencies = parsed.dependencies;
  metadata = parsed.metadata;
  html = parsed.html;

  // A post made from one image file is captioned with its description,
  // unless a camera wrote it. The images of a folder post keep their
  // filename captions. Checked before baking, which could change the text.
  var exif = extras && extras.exif;
  var captioned =
    !options.inFolderPost &&
    !!exif &&
    typeof exif.ImageDescription === "string" &&
    !!exif.ImageDescription.trim() &&
    !isCameraDefault(exif.ImageDescription, exif);

  // Baked before the plugins run, since the Caption plugin puts it into
  // the post's HTML
  var descriptionDependencies = await description(blog, path, extras);
  var caption = captioned ? exif.ImageDescription : undefined;

  debug("Blog:", blog.id, path, "running through plugins");

  // We pass the contents to the plugins for
  // this blog. The resulting HTML is now ready.
  //
  // The first image of a post is the one its thumbnails are made from, so the
  // Image plugin makes them while it has the image, unless the metadata names
  // another, or the post is a folder's, whose files are joined after this.
  var [pluginHTML, newDependencies] = await Plugins(blog, path, html, {
    caption: caption,
    seedThumbnail:
      !options.inFolderPost && !metadataCaseInsensitive(metadata).thumbnail,
  });

  debug("Blog:", blog.id, path, "finished plugins");

  html = fixMustache(pluginHTML);
  newDependencies = newDependencies.concat(descriptionDependencies);
  dependencies = Array.from(new Set(dependencies.concat(newDependencies)));

  return [html, metadata, stat, dependencies, extras];
}

module.exports = single;

// An image's ImageDescription is Markdown (converters/img/markdown.js) kept
// in extras.exif, outside the HTML the plugins see. It goes through the
// same steps as a post's body, in the same order: relative links resolved
// against the image's path, wikilinks (when that plugin is enabled), and
// folder files baked into CDN URLs. Resolves to the dependencies they add.
async function description(blog, path, extras) {
  var html = extras && extras.exif && extras.exif.ImageDescription;

  if (typeof html !== "string" || !html) return [];

  var newDependencies = [];

  try {
    var parsed = Dependencies(path, html, {});
    html = parsed.html;
    newDependencies = newDependencies.concat(parsed.dependencies);

    if (
      html.indexOf("wikilink") > -1 &&
      blog.plugins &&
      blog.plugins.wikilinks &&
      blog.plugins.wikilinks.enabled
    ) {
      var $ = cheerio.load(html, { decodeEntities: false }, false);
      var result = await wikilinks.render($, { blogID: blog.id, path: path });
      html = $.html();
      newDependencies = newDependencies.concat(
        (result && result.newDependencies) || []
      );
    }

    var baked = await bakeHTML(html, {
      blogID: blog.id,
      handle: blog.handle,
      domain: blog.domain,
      path: path,
    });

    extras.exif.ImageDescription = baked.html;
    return newDependencies.concat(baked.dependencies);
  } catch (err) {
    // Like a plugin that fails, the description is left as it is
    debug("Blog:", blog.id, path, "description error", err);
    return [];
  }
}

function fixMustache(str) {
  return str.split("{{&gt;").join("{{>");
}

function cannotConvert(path) {
  return new Error("Cannot turn this path into an entry: " + path);
}
