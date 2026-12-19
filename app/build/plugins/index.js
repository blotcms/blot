const { marked } = require("marked");
const config = require("../../config");
const cheerio = require("cheerio");
const fs = require("fs");
const ensure = require("../../helper/ensure");
const extend = require("../../helper/extend");
const deCamelize = require("../../helper/deCamelize");
const time = require("../time");
const _ = require("lodash");
const BLOT_CDN_TOKEN = require("../../blog/render/replaceFolderLinks/cdnToken");
const { GLOBAL_STATIC_SUBDIRECTORIES } = require("../../blog/lib/staticPaths");
const { staticSuffix } = require("../../blog/lib/staticVersion");

// A plugin's public.css is appended to a blog's stylesheet by {{{app_css}}},
// after the template has been wrapped for the CDN, so its links to Blot's own
// static files (the KaTeX fonts) would reach the origin. Point them at the
// CDN, which serves the same paths, through the token the render middleware
// swaps for the real origin, each with its file's version
// (blog/lib/staticVersion).
const GLOBAL_STATIC_URL = new RegExp(
  "url\\((\\s*['\"]?)((?:" +
    GLOBAL_STATIC_SUBDIRECTORIES.join("|") +
    ")/[^'\")\\s?#]*)([^'\")\\s]*)",
  "g"
);

function cdnGlobalStaticUrls(css) {
  return css.replace(GLOBAL_STATIC_URL, (match, quote, path, suffix) => {
    let decoded = path;

    try {
      decoded = decodeURIComponent(path);
    } catch (err) {
      // e.g. a lone '%': looked up as written
    }

    return (
      "url(" + quote + BLOT_CDN_TOKEN + path + staticSuffix(decoded, suffix)
    );
  });
}

// Wait 10 minutes to go to next plugin
const TIMEOUT = 10 * 60 * 1000;

// Will contain a dictionary
// of every public plugin on
// blog, can be used to render a string
const defaultPlugins = {};

const loaded = loadPlugins({
  analytics: require("./analytics"),
  autoImage: require("./autoImage"),
  bluesky: require("./bluesky"),
  blueskyComments: require("./blueskyComments"),
  codeHighlighting: require("./codeHighlighting"),
  disqus: require("./disqus"),
  externalLinks: require("./externalLinks"),
  flickr: require("./flickr"),
  image: require("./image"),
  imageCaption: require("./imageCaption"),
  injectTitle: require("./injectTitle"),
  katex: require("./katex"),
  linebreaks: require("./linebreaks"),
  mediaPreload: require("./mediaPreload"),
  callouts: require("./callouts"),
  linkScreenshot: require("./linkScreenshot"),
  titlecase: require("./titlecase"),
  twitter: require("./twitter"),
  typeset: require("./typeset"),
  videoEmbeds: require("./videoEmbeds"),
  // After twitter and videoEmbeds, so a link they embed stays an embed: a
  // card replaces the link's text, which they look for.
  linkCards: require("./linkCards"),
  wikilinks: require("./wikilinks"),
  zoom: require("./zoom"),
  // Must run last: it bakes any remaining folder-relative href/src/poster/
  // srcset into a versioned CDN URL, so it needs to run after every plugin
  // that could itself introduce a new folder-relative link (e.g. autoImage).
  folderAssets: require("./folderAssets"),
});

const list = loaded.list;
const plugins = loaded.plugins;
const prerenderers = loaded.prerenderers;

// Takes a string and based on the user's
// plugins converts it into an HTML string. Resolves to
// [html, dependencies]. extra.caption is the caption of a post made from
// an image file, for the Caption plugin. extra.seedThumbnail is for the Image
// plugin (see ./image).
async function convert(blog, path, contents, extra = {}) {
  ensure(contents, "string").and(path, "string").and(blog, "object");

  const enabled = Enabled(blog.plugins);
  let dependencies = [];

  // This is passed to all plugins
  // I need to change this when we move
  // to HTTPS... Ideally it shouldn't be
  // needed. I'd look up local files on disk...
  const globalOptions = {
    isHTML: isHTML(path),
    domain: blog.domain,
    handle: blog.handle,
    blogID: blog.id,
    path: path,
    baseURL: "https://" + blog.handle + "." + config.host,
  };

  if (extra.caption) globalOptions.caption = extra.caption;

  // The image plugin makes the post's first image's thumbnails with the image
  if (extra.seedThumbnail) globalOptions.seedThumbnail = true;

  for (const plugin of prerenderers) {
    const id = plugin.id;

    // Only skip this plugin if it's optional
    // and if the user has disabled it.
    if (plugin.optional && !enabled[id]) {
      continue;
    }

    // The options for this plugin are not
    // neccessarily associated with the blog,
    // especially if it is a required plugin
    const blogOptions = blog.plugins[id] ? blog.plugins[id].options : {};
    const options = {};
    const prerender = plugin.prerender;

    extend(options).and(blogOptions).and(globalOptions);

    try {
      const result = await runPlugin(id, function () {
        return prerender(contents, options);
      });

      if (result) contents = result;
    } catch (err) {
      // A plugin that fails is skipped
    }
  }

  // Don't decode entities, preserve the original content
  const $ = cheerio.load(contents, { decodeEntities: false }, false);

  for (const plugin of plugins) {
    const id = plugin.id;

    if (!plugin.render) continue;

    if (plugin.optional && !plugin.setByTemplate && !enabled[id]) {
      continue;
    }

    const options = {};
    const blogOptions = blog.plugins[id] ? blog.plugins[id].options : {};

    extend(options).and(blogOptions).and(globalOptions);

    try {
      const result = await runPlugin(id, function () {
        // Plugins resolve to { newDependencies } to allow us to extend
        // the result object with future fields (e.g. toc).
        return plugin.render($, options);
      });

      const res = Array.isArray(result)
        ? { newDependencies: result }
        : result || {};

      if (res.newDependencies) {
        dependencies = dependencies.concat(res.newDependencies);
      }
    } catch (err) {
      // A plugin that fails is skipped
    }
  }

  // A code block that scrolls sideways can only be reached with the keyboard
  // if it can take focus. Every converter's output passes through here, and
  // an author's own tabindex is kept.
  $("pre").each(function (i, el) {
    if (el.attribs && el.attribs.tabindex === undefined)
      $(el).attr("tabindex", "0");
  });

  // Return the entry's completed HTML
  // pass the HTML so it can be rendered totally tast
  return [$.html(), dependencies];
}

// Calls a plugin, which returns a promise, and resolves with its value once it
// has settled, or with undefined once TIMEOUT has passed without it doing so,
// so that one plugin that never settles cannot hold up the others. A plugin
// that rejects, or throws before returning, makes runPlugin throw its error.
async function runPlugin(id, call) {
  let timeout;
  const timedOut = new Promise(function (resolve) {
    timeout = Timeout(id, resolve);
  });

  time(id);

  const settled = (async function () {
    try {
      return await call();
    } finally {
      time.end(id);
      clearTimeout(timeout);
    }
  })();

  return await Promise.race([settled, timedOut]);
}

// Load plugin templates. This is synchronous work, so it is
// async only to match the callback API it used to have.
async function load(file, blogPlugins) {
  let response = "";

  for (const i in blogPlugins) {
    if (blogPlugins[i].enabled && list[i]) {
      if (file === "entryHTML" && list[i].entryHTML)
        response += list[i].entryHTML || "";

      if (file === "css" && list[i].publicCSS)
        response += list[i].publicCSS || "";

      if (file === "js" && list[i].publicJS) response += list[i].publicJS || "";
    }
  }

  return response;
}

function Enabled(blogPlugins) {
  const enabled = {};

  for (const i in blogPlugins) if (blogPlugins[i].enabled) enabled[i] = true;

  return enabled;
}

function isHTML(path) {
  return path.slice(-5) === ".html" || path.slice(-4) === ".htm";
}

function read(name, file) {
  const path = __dirname + "/" + name + "/" + file;

  let contents = "";

  try {
    contents = fs.readFileSync(path, "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }

  return contents;
}

function loadPlugins(plugins) {
  const _list = {};
  const _plugins = [];
  const _prerenderers = [];

  Object.keys(plugins).forEach(function (name) {
    const plugin = plugins[name];

    if (plugin.disabled) return;

    // Generate the title and ID automatically
    // for each plugin to avoid bloatage
    // Plugins are used by default unless
    // explicitly blacklisted in config
    plugin.title = plugin.title || deCamelize(name);
    plugin.description = marked.parse(plugin.description || "");
    plugin.id = name;

    // undefined -> true, defined to defined
    plugin.optional =
      plugin.optional === undefined || plugin.optional !== false;
    plugin.isDefault =
      plugin.isDefault === undefined || plugin.isDefault !== false;

    // undefined -> false, defined to defined
    plugin.first = !!plugin.first;

    // This goes on the plugin settings page
    // and is used to pass options to each plugin
    // JS to be appended to every user blog
    // CSS to be appended to every user blog
    // HTML to be appended to every full entry
    plugin.formHTML = read(name, "form.html");
    // A plugin can supply publicJS itself (e.g. from an npm package) instead
    // of a public.js file.
    plugin.publicJS =
      typeof plugin.publicJS === "string"
        ? plugin.publicJS
        : read(name, "public.js");
    plugin.publicCSS = cdnGlobalStaticUrls(read(name, "public.css"));
    plugin.entryHTML = read(name, "entry.html");

    // Store this plugin for internal use
    // plugins[name] = plugin;
    if (plugin.first) {
      _plugins.unshift(plugin);
    } else {
      _plugins.push(plugin);
    }

    if (plugin.prerender) {
      _prerenderers.push(plugin);
    }

    _list[name] = plugin;

    // Push this plugin to the list of
    // default plugins for each user. Templates turn a setByTemplate plugin
    // on or off, so blogs store nothing for it
    if (plugin.setByTemplate) return;

    defaultPlugins[name] = {
      enabled: plugin.isDefault,
      options: _.cloneDeep(plugin.options || {}),
    };
  });

  return {
    plugins: _plugins,
    prerenderers: _prerenderers,
    list: _list,
  };
}

function Timeout(name, onTimeout) {
  return setTimeout(function () {
    console.warn(name + " timed out. Moving to next plugin.");
    onTimeout();
  }, TIMEOUT);
}

module.exports = {
  convert: convert,
  load: load,
  list: list,
  defaultList: defaultPlugins,
};
