const { isUtf8 } = require("buffer");
const folder = require("../../storage/folder");
const basename = require("path").basename;
const getMetadata = require("./getMetadata");
const setMetadata = require("./setMetadata");
const getView = require("./getView");
const makeID = require("./util/makeID");
const setView = require("./setView");
const updateCdnManifest = require("./util/updateCdnManifest");
const shouldIgnoreFile = require("../../clients/util/shouldIgnoreFile");
const MAX_SIZE = 2.5 * 1000 * 1000; // 2.5mb
const PACKAGE = "package.json";
const savePackage = require("./package").save;
const client = require("../client");
const hash = require("../../helper/hash");
const key = require("./key");
const ERROR = require("../../blog/render/error");
const dropView = require("./dropView");
const Blog = require("../blog");
const create = require("./create");
const improveJSONErrorMessage = require("./util/improveJSONErrorMessage");
const improveMustacheErrorMessage = require("./util/improveMustacheErrorMessage");

// dir is the template's directory in the blog's folder, e.g. "/Templates/blog"
module.exports = async function readFromFolder(blogID, dir) {
  // check the directory exists
  const entries = await folder.listNames(blogID, dir);

  const contents = entries.map(function (entry) {
    return entry.name;
  });

  if (!contents.length) throw new Error("No files found in " + dir);

  const id = makeID(blogID, basename(dir));
  let template;

  try {
    template = await getMetadata(id);
  } catch (err) {
    // Only a missing template is created here. Any other error (e.g. Redis
    // unavailable) must reach the callback, or buildFromFolder stalls and
    // the sync never releases the folder lock.
    if (err.code !== "ENOENT") throw err;
  }

  if (!template) {
    await create(blogID, basename(dir), { slug: basename(dir) });
  }

  const errors = {};
  const pkg = await loadPackage(blogID, id, dir);
  const views = pkg.views;
  const enabled = pkg.enabled;

  if (pkg.error) {
    errors["package.json"] = pkg.error.message;
  }

  try {
    await removeDeletedViews(id, contents);
  } catch (removeErrors) {
    // todo handle these
  }

  // What each view was last read from, and the views that exist now: a view
  // whose file and package.json settings are as they were when it was last
  // saved from the folder is left as it is, without reading the file
  let sources = {};
  let existing = new Set();

  try {
    const [storedSources, viewNames] = await Promise.all([
      client.hGetAll(key.viewSources(id)),
      client.sMembers(key.allViews(id)),
    ]);
    sources = storedSources || {};
    existing = new Set(viewNames);
  } catch (err) {
    // read every file
  }

  // A view refused for a loop is tried again at the end, since the loop may only
  // be with the last version of a file further down this list
  const queue = contents.slice();
  const triedAgain = new Set();

  for (const name of queue) {
    // Skip ignored files or Package.json or dotfiles
    if (name === PACKAGE || shouldIgnoreFile(name) || name.startsWith("."))
      continue;

    let stat;

    try {
      stat = await folder.stat(blogID, dir + "/" + name, { sha1: true });
    } catch (err) {
      continue;
    }

    // Skip folders, or files which are too large
    if (!stat || stat.size > MAX_SIZE || stat.isDirectory) continue;

    // Settings kept while package.json can't be read are looked at again once
    // it can, even if it then has none for this view
    const source = fingerprint(stat, pkg.read ? views[name] : "unread");

    if (source && sources[name] === source && existing.has(name)) continue;

    let buffer;

    try {
      buffer = await folder.read(blogID, dir + "/" + name);
    } catch (err) {
      continue;
    }

    // A view is text. Images, fonts and other binary files stay in the
    // blog's folder and are served as files, because reading their bytes as
    // UTF-8 would corrupt them. A view saved from one before is dropped.
    if (buffer.includes(0) || !isUtf8(buffer)) {
      if (existing.has(name)) await dropView(id, name);
      continue;
    }

    const content = readText(buffer);
    let view;

    // We look up this view file to merge any existing properties
    // Should this really be handled by setView? It looks like
    // setView already calls getView...
    try {
      view = await getView(id, name);
    } catch (err) {
      // getView returns an error if the view does not exist
      // We want to be able to create new views using local editing
      // we so ignore this error, and create the view object as needed
      view = undefined;
    }

    view = view || {};
    view.name = view.name || name;

    // Views might not exist if there's an error
    // with the template's package.json file
    const settings = (views && views[name]) || {};

    // What package.json no longer sets goes back to the default. Without a
    // package.json, which can arrive after the view's file, it stays.
    if (pkg.read) {
      view.locals = {};
      view.partials = {};
      delete view.url;
      delete view.urlPatterns;
    }

    for (const i in settings) view[i] = settings[i];

    view.content = content;

    // A url in package.json replaces the stored patterns, which may be the
    // default ones: a client can sync the view's file before package.json
    if (
      (!settings.url || settings.urlPatterns) &&
      Array.isArray(view.urlPatterns) &&
      view.urlPatterns.length
    ) {
      view.url = view.urlPatterns;
    }
    view.url = view.url || "/" + view.name;

    delete errors[view.name];

    try {
      await setView(id, view, { source, skipManifest: true });
    } catch (err) {
      // Left alone, like a file over MAX_SIZE above: it isn't a view, and an
      // error here would replace every page of the template's preview
      if (err.code === "VIEW_TOO_LARGE") continue;

      // we expose this error to the developer on
      // the preview subdomain
      errors[view.name] = improveMustacheErrorMessage(err, content);

      if (err.message === ERROR.INFINITE().message && !triedAgain.has(name)) {
        triedAgain.add(name);
        queue.push(name);
      }
    }
  }

  // A template read from the blog's folder is edited there, with
  // or without a package.json: every sync rebuilds it from these
  // files, so dashboard saves must be written back to them
  // (dashboard/site/template/save/writeChangeToFolder.js)
  await setMetadata(id, { errors, localEditing: true }, { skipManifest: true });

  if (enabled === true) {
    await Blog.set(blogID, { template: id });
  }

  // The CDN manifest renders and minifies every view it links, so it is
  // updated once, here, rather than after each view saved. setView and
  // setMetadata give the template a new cacheID whenever they change it. An
  // update that fails leaves its key behind, so the next build updates the
  // manifest again even when nothing else has changed by then.
  let after = await getMetadata(id);
  const pendingKey = key.manifestPending(id);

  if (
    !template ||
    after.cacheID !== template.cacheID ||
    (await client.exists(pendingKey)) > 0
  ) {
    await client.set(pendingKey, "1");
    await updateCdnManifest(id);
    await client.del(pendingKey);
    after = await getMetadata(id);
  }

  return after;
};

// The file's bytes (its SHA-1, from the folder's index) and the view's
// settings in package.json, which together make the view. Null when the index
// has no hash, so the file is read.
// "text:" was added when binary files stopped being saved as views, so each
// view is read once more and one saved from a binary file before is dropped
function fingerprint(stat, settings) {
  if (!stat.sha1) return null;

  return "text:" + stat.sha1 + ":" + hash(JSON.stringify(settings || null));
}

// Some editors on Windows start a file with a byte order mark, which they don't
// show. JSON.parse refuses it, and in a partial it ends up inside the page,
// where it closes the <head> or hides the first rule of a stylesheet.
function readText(buffer) {
  return buffer.toString("utf-8").replace(/^\uFEFF/, "");
}

// Never rejects: resolves to { error, views, enabled }, where views and
// enabled are set whenever the package.json could be read, even if saving
// it failed
async function loadPackage(blogID, id, dir) {
  let buffer;

  try {
    buffer = await folder.read(blogID, dir + "/" + PACKAGE);
  } catch (err) {
    // Package.json is optional
    if (err.code === "ENOENT") return { views: {} };

    return { error: new Error("Invalid package.json file: " + err.code) };
  }

  const contents = readText(buffer);

  let metadata;

  try {
    metadata = JSON.parse(contents);
  } catch (err) {
    return { error: new Error(improveJSONErrorMessage(err, contents)) };
  }

  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata))
    return {
      error: new Error("package.json must be an object, starting with {"),
    };

  metadata.localEditing = true;

  try {
    // Removing locals altogether empties them, as removing one of them does
    const saved = { locals: {}, ...metadata };
    const views = await savePackage(id, saved, { skipManifest: true });
    return { views: views, enabled: metadata.enabled, read: true };
  } catch (err) {
    return { error: err, views: err.views, enabled: metadata.enabled };
  }
}

async function removeDeletedViews(templateID, contents) {
  const viewsToRemove = [];
  const viewNames = await client.sMembers(key.allViews(templateID));

  for (const viewName of viewNames) {
    // An old view can be stored without its file's extension
    const found = contents.some(
      (fileName) =>
        fileName === viewName ||
        (!viewName.includes(".") &&
          fileName.slice(0, fileName.lastIndexOf(".")) === viewName)
    );
    if (!found) viewsToRemove.push(viewName);
  }

  for (const viewName of viewsToRemove) {
    await dropView(templateID, viewName);
  }
}
