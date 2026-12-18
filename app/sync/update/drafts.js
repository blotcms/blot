const config = require("../../config");
const fs = require("fs-extra");
const Mustache = require("mustache");
const render = Mustache.render;

// The script tag inserted into the head of
// every draft preview. This calls Blot's server to update shit
const injectionPath = __dirname + "/preview/injection.html";
const draftContainer = __dirname + "/preview/wrapper.html";

const ensure = require("../../helper/ensure");
const storage = require("../../storage/folder");

const routePrefix = "/draft";
const viewPrefix = "/view";
const streamPrefix = "/stream";

const extname = require("path").extname;
const basename = require("path").basename;

const PREVIEW_PREFIX = "[preview]";
const PREVIEW_APPENDIX = ".preview.html";
const PREVIEW_META_TAG = '<meta data-blot-document="preview-container"/>';

const DRAFT_PREFIX = "[draft]";
const DRAFT_DIRECTORY = "/drafts/";

// /drafts/foo.txt
// /drafts/foo.preview.html

// /[draft] hello.html
// /[draft] hello.preview.html

// /hello [draft].txt
// /hello [draft].preview.html

const cheerio = require("cheerio");

// The routes end in an optional wildcard, which Express 5 needs named:
// /draft/view/{*splat} matches /draft/view/ and everything below it
const WILDCARD = "{*splat}";
const streamRoute = routePrefix + streamPrefix + "/" + WILDCARD;
const viewRoute = routePrefix + viewPrefix + "/" + WILDCARD;

module.exports = (function () {
  function viewURL(handle, filePath) {
    return (
      "http://" +
      handle +
      "." +
      config.host +
      viewRoute.slice(0, -(WILDCARD.length + 1)) +
      filePath
    );
  }

  function getPath(url, routeName) {
    // matches the wildcard param, no trailing slash
    let filePath = url.slice(routeName.length - (WILDCARD.length + 1));

    // Recode the path
    filePath = decodeURIComponent(filePath);

    return filePath;
  }

  // Resolves to { html, bodyHTML }: the page with the stream script in its
  // head, and its body. Never rejects: a page cheerio can't parse is
  // returned as it is, and one the script can't be added to without it.
  async function injectScript(html, filePath) {
    let $;

    try {
      $ = cheerio.load(html || "", { decodeEntities: false });
    } catch (e) {
      return { html: html, bodyHTML: html };
    }

    let scriptTag;

    try {
      scriptTag = await fs.readFile(injectionPath, "utf-8");
    } catch (err) {}

    if (scriptTag) {
      try {
        scriptTag = Mustache.render(scriptTag, {
          streamURL:
            streamRoute.slice(0, -WILDCARD.length) +
            encodeURIComponent(filePath.slice(1)),
        });
        $("head").append(scriptTag);
      } catch (e) {}
    }

    return { html: $.html(), bodyHTML: $("body").html() };
  }

  async function previewFile(handle, path) {
    ensure(handle, "string").and(path, "string");

    const contents = await fs.readFile(draftContainer, "utf-8");

    if (!contents) throw "No contents";

    const draftURL = viewURL(handle, path);

    const view = {
      draftURL: draftURL,
      title: basename(path).split("[draft]").join("").trim(),
    };

    return render(contents, view);
  }

  function previewPath(filePath) {
    ensure(filePath, "string");

    if (filePath.toLowerCase().indexOf(DRAFT_DIRECTORY) > -1)
      return filePath + PREVIEW_APPENDIX;

    filePath = filePath.split(DRAFT_PREFIX).join(PREVIEW_PREFIX);
    filePath += ".html";

    return filePath;
  }

  async function isDraft(blog_id, path) {
    const name = basename(path) || "";
    const has_prefix = name.slice(0, DRAFT_PREFIX.length) === DRAFT_PREFIX;
    const is_outside_draft_directory =
      path.toLowerCase().indexOf(DRAFT_DIRECTORY) === -1;

    if (has_prefix) return true;

    if (is_outside_draft_directory) return false;

    // if the file is inside a draft directory but not itself
    // a preview file then it must be a draft.
    return !(await isPreview(blog_id, path));
  }

  async function isPreview(blog_id, path) {
    const name = basename(path) || "";
    const extension = extname(path) || "";

    // Preview files are always HTML
    if (extension !== ".html") return false;

    // Legacy preview files end in .preview.html
    if (name.slice(-PREVIEW_APPENDIX.length) === PREVIEW_APPENDIX) return true;

    // Legacy preview files might start with [preview]
    if (name.slice(0, PREVIEW_PREFIX.length) === PREVIEW_PREFIX) return true;

    const buffer = await storage.read(blog_id, path);
    const contents = buffer.toString("utf-8");

    return contents.indexOf(PREVIEW_META_TAG) > -1;
  }

  // Whether path is a preview Blot wrote beside a draft in a drafts folder
  // (/Drafts/x.md.preview.html) whose draft is no longer in one: the folder
  // was renamed or the pair moved out of it, and the preview went too.
  // previewPath never names a .preview.html outside a drafts folder, and only
  // a file with Blot's own wrapper in it counts, so a file of the customer's
  // which happens to have such a name is never taken for one.
  async function isStrayPreview(blog_id, path) {
    const name = basename(path) || "";

    if (name.slice(-PREVIEW_APPENDIX.length) !== PREVIEW_APPENDIX) return false;

    const draft = path.slice(0, -PREVIEW_APPENDIX.length);
    if (draft.toLowerCase().indexOf(DRAFT_DIRECTORY) > -1) return false;

    let buffer;

    try {
      buffer = await storage.read(blog_id, path);
    } catch (err) {
      if (err.code === "ENOENT" || err.code === "EISDIR") return false;
      throw err;
    }

    return buffer.toString("utf-8").indexOf(PREVIEW_META_TAG) > -1;
  }

  return {
    getPath: getPath,
    viewURL: viewURL,
    injectScript: injectScript,
    isDraft: isDraft,
    isPreview: isPreview,
    isStrayPreview: isStrayPreview,
    previewFile: previewFile,
    previewPath: previewPath,
    streamRoute: streamRoute,
    viewRoute: viewRoute,
  };
})();
