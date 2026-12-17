const fs = require("fs-extra");
const client = require("../../models/client");
const Blog = require("../../models/blog");
const Entry = require("../../models/entry");
const File = require("../../models/file");
const Template = require("../../models/template");
const Redirects = require("../../models/redirects");
const notFoundKey = require("../../models/404/key");
const templateKey = require("../../models/template/key");
const assets = require("../../storage/assets");
const blogFolder = require("../../clients/folder");
const sync = require("../../sync");
const { findMultiFolder } = require("../../build");
const { Archive } = require("./archive");
const source = require("./source");

// Restores an export (app/export) into a blog: its settings, templates,
// generated assets, entries' dates and guids, folder, former URLs, redirects
// and 404s. Only into an empty blog (isEmpty): nothing it has is merged or
// overwritten, except the template a new blog starts with.
//
// Each step can run again on a blog it has already run on, so a restore cut
// short (a deploy) is run again from the step it was on: options.state is
// where it got to ({ step, files }), and options.save(state) is called as it
// moves on. The folder, the longest step, is written in batches, each in a
// sync of its own, so the folder lock is never held for long.

const STEPS = [
  "settings",
  "templates",
  "assets",
  "hints",
  "folder",
  "links",
  "install",
  "done",
];

// Files per sync
const FOLDER_BATCH = 100;

// Settings a restore never takes from an export, since the blog keeps its
// own. accessVersion is one because the password is never exported, so a
// restored site starts public (#3207); collect.js leaves it out as well.
const KEEP = [
  "id",
  "owner",
  "cacheID",
  "status",
  "isDisabled",
  "handle",
  "accessVersion",
];

// Set on their own, after the rest: the domain may be claimed, and the
// template is only there once the templates and folder are
const LATER = ["domain", "template", "client"];

class RestoreError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code || "ERESTORE";
  }
}

// Whether the blog has nothing a restore would overwrite: no files in its
// folder, no entries and no client connected
async function isEmpty(blog) {
  if (blog.client) return false;

  const [{ files }, entries] = await Promise.all([
    File.totals(blog.id),
    client.zCard("blog:" + blog.id + ":all"),
  ]);

  return files === 0 && entries === 0;
}

// A string or JSON value with the old blog's ID in it, rewritten to the new:
// avatar and template asset URLs have the ID in their path
function rewriteID(value, fromID, toID) {
  if (!fromID || fromID === toID) return value;

  const text = typeof value === "string" ? value : JSON.stringify(value);

  if (!text || !text.includes(fromID)) return value;

  const replaced = text.split(fromID).join(toID);

  return typeof value === "string" ? replaced : JSON.parse(replaced);
}

function notice(report, code, message) {
  report.notices.push({ code, message });
}

// The settings, without the ones a restore keeps or sets later, and of the
// type the blog's scheme declares
function pickSettings(settings, fromID, toID) {
  const result = {};

  for (const name of Object.keys(Blog.scheme.TYPE)) {
    if (KEEP.includes(name) || LATER.includes(name)) continue;
    if (settings[name] === undefined || settings[name] === null) continue;

    const expected = Blog.scheme.TYPE[name];
    const value = settings[name];
    const kind = Array.isArray(value) ? "array" : typeof value;
    const wanted =
      typeof expected === "string"
        ? expected
        : Array.isArray(expected)
          ? "array"
          : "object";

    if (kind !== wanted) continue;

    result[name] = rewriteID(value, fromID, toID);
  }

  return result;
}

// Blog.set with every setting at once, or one at a time if that is refused,
// so one setting the blog won't take doesn't lose the others
async function setEach(blogID, updates, report) {
  try {
    await Blog.set(blogID, updates);
    return;
  } catch (err) {
    if (err instanceof Error && !(err instanceof TypeError)) throw err;
  }

  for (const name of Object.keys(updates)) {
    try {
      await Blog.set(blogID, { [name]: updates[name] });
    } catch (err) {
      if (err instanceof Error && !(err instanceof TypeError)) throw err;
      notice(report, "setting", "The setting '" + name + "' was not restored");
    }
  }
}

async function restoreSettings(blog, data, report) {
  await setEach(
    blog.id,
    pickSettings(data.settings, data.sourceBlogID, blog.id),
    report
  );

  const domain = data.settings.domain;

  if (typeof domain === "string" && domain) {
    const owner = await client.get(Blog.key.domain(domain));

    if (owner && owner !== blog.id) {
      notice(
        report,
        "domain",
        domain +
          " is still connected to another site, so it was not added to this one"
      );
    } else {
      try {
        await Blog.set(blog.id, { domain });
      } catch (err) {
        if (err instanceof Error && !(err instanceof TypeError)) throw err;
        notice(report, "domain", domain + " could not be added to this site");
      }
    }
  }

  if (typeof data.settings.client === "string" && data.settings.client)
    report.client = data.settings.client;
}

async function restoreTemplates(blog, data, archive, report) {
  for (const template of data.templates) {
    if (template.localEditing) continue;

    const pkg = rewriteID(template.package, data.sourceBlogID, blog.id);
    const metadata = {
      description: template.description,
      locals: source.isObject(pkg.locals) ? pkg.locals : {},
    };

    // The template keeps its identity: a renamed template's ID still comes
    // from the name it was created with, and settings.template names that
    // ID. So it is created under the old ID's suffix, then given its name.
    const suffix =
      template.id && template.id.indexOf(":") > -1
        ? template.id.slice(template.id.indexOf(":") + 1)
        : template.slug;
    const id = Template.makeID(blog.id, suffix);

    try {
      await Template.create(blog.id, suffix, metadata);
    } catch (err) {
      // The template the blog started with, or one a run cut short made
      if (err.code !== "EEXISTS") throw err;
    }

    await Template.setMetadata(id, {
      name: template.name,
      locals: metadata.locals,
      description: metadata.description,
    });

    const settings = source.isObject(pkg.views) ? pkg.views : {};

    for (const view of template.views) {
      const content = rewriteID(
        (await archive.buffer(view.entry, 2 * 1024 * 1024)).toString(),
        data.sourceBlogID,
        blog.id
      );
      const extra = source.isObject(settings[view.name])
        ? settings[view.name]
        : {};
      const update = { name: view.name, content };

      if (typeof extra.url === "string" || Array.isArray(extra.url))
        update.url = extra.url;
      else update.url = await urlFrom(template.urlsFrom, view.name);

      if (source.isObject(extra.locals)) update.locals = extra.locals;
      if (source.isObject(extra.partials)) update.partials = extra.partials;

      try {
        await Template.setView(id, update, { skipManifest: true });
      } catch (err) {
        notice(
          report,
          "template",
          "The view " +
            view.name +
            " of the template " +
            template.name +
            " could not be restored: " +
            err.message
        );
      }
    }

    report.counts.templates++;
  }
}

// A view's URL when the export has none: the URL of the view of the same
// name in the site template it was cloned from, or else its own name
async function urlFrom(siteTemplateID, name) {
  if (siteTemplateID) {
    const view = await Template.getView(siteTemplateID, name).catch(() => null);

    if (view) {
      if (Array.isArray(view.urlPatterns) && view.urlPatterns.length)
        return view.urlPatterns;
      if (view.url) return view.url;
    }
  }

  return "/" + name;
}

async function restoreAssets(blog, data, archive, report) {
  const relPaths = new Map(data.assets.map((a) => [a.entry, a.relPath]));

  // writeFrom copies the file; archive.each removes it after
  await archive.each([...relPaths.keys()], async (entry, local) => {
    await assets.writeFrom(blog.id, relPaths.get(entry), local);
    report.counts.assets++;
  });
}

async function restoreHints(blog, data) {
  await Entry.restoreHints.set(blog.id, data.entries);
}

// A local-editing template's text files: its package.json and views may link
// its uploaded images under the old blog's ID
const TEMPLATE_TEXT = /\.(json|html?|css|js|txt|xml|rss|svg)$/i;
const MAX_REWRITE_BYTES = 2 * 1024 * 1024;

function isTemplateText(relPath) {
  return /^\/templates\/[^/]+\//i.test(relPath) && TEMPLATE_TEXT.test(relPath);
}

// The folder, FOLDER_BATCH entries at a time, each batch in a sync of its
// own and read from the archive by one job
async function restoreFolder(blog, data, archive, state, save, report) {
  const items = data.folder;

  for (let start = state.files || 0; start < items.length;) {
    const batch = items.slice(start, start + FOLDER_BATCH);
    const files = new Map();

    for (const item of batch)
      if (!item.isDirectory) files.set(item.entry, item.relPath);

    await sync(blog.id, async function (folder) {
      for (const item of batch) {
        if (!item.isDirectory) continue;
        await blogFolder.mkdir(blog, item.relPath);
        report.counts.directories++;
      }

      await archive.each([...files.keys()], async (entry, local) => {
        const relPath = files.get(entry);

        if (
          isTemplateText(relPath) &&
          data.sourceBlogID &&
          (await fs.stat(local)).size <= MAX_REWRITE_BYTES
        ) {
          const text = await fs.readFile(local, "utf8");
          const rewritten = rewriteID(text, data.sourceBlogID, blog.id);
          if (rewritten !== text) await fs.writeFile(local, rewritten);
        }

        await blogFolder.writeFrom(blog, relPath, local);

        // A file of a "+" folder is built with the rest of its folder,
        // once they are all here (below)
        if (!findMultiFolder(relPath)) await folder.update(relPath);
        report.counts.files++;
      });
    });

    start += batch.length;
    state.files = start;
    await save(state);
  }

  // A "+" folder is one post, built from all its files, and its first build
  // is the one which takes the date it had: with a file missing the hash of
  // its sources is not the one the export has. So they are built now, once
  // all their files are here, in syncs of their own. Every file of the folder
  // is updated, not just one: a file the build skips (a dotfile, an
  // underscore) can't then be the folder's only trigger, and posts which
  // link to any of its files are rebuilt. This runs again, and does nothing
  // to a folder already built, if the step does.
  const folders = new Map();

  for (const item of items) {
    if (item.isDirectory) continue;

    const multi = findMultiFolder(item.relPath);
    if (!multi) continue;

    if (!folders.has(multi.folderPath)) folders.set(multi.folderPath, []);
    folders.get(multi.folderPath).push(item.relPath);
  }

  const groups = [...folders.values()];

  for (let start = 0; start < groups.length; start += FOLDER_BATCH) {
    const batch = groups.slice(start, start + FOLDER_BATCH);

    await sync(blog.id, async function (folder) {
      for (const paths of batch)
        for (const relPath of paths) await folder.update(relPath);
    });
  }
}

// The former URLs of entries, so old links still resolve, then the redirects
// and the 404 log
async function restoreLinks(blog, data, report) {
  for (const path of Object.keys(data.entries)) {
    const formerURLs = data.entries[path].formerURLs;

    if (!formerURLs.length) continue;

    const entry = await Entry.get(blog.id, path);

    if (!entry || entry.deleted) continue;

    for (const url of formerURLs) {
      // NX: an entry here which has that URL keeps it
      await client.set(Entry.key.url(blog.id, url), entry.id, { NX: true });
    }
  }

  if (data.redirects.length) {
    await Redirects.set(blog.id, data.redirects);
    report.counts.redirects = data.redirects.length;
  }

  if (data.notFound.log.length) {
    await client.zAdd(
      notFoundKey.everything(blog.id),
      data.notFound.log.map(({ url, at }) => ({ score: at, value: url }))
    );
    report.counts.notFound = data.notFound.log.length;
  }

  if (data.notFound.ignored.length)
    await client.sAdd(notFoundKey.ignore(blog.id), data.notFound.ignored);
}

// The template the old blog used, under this blog's ID
async function installTemplate(blog, data, report) {
  const wanted = data.settings.template;

  if (typeof wanted !== "string" || !wanted) return;

  let id = wanted;

  if (data.sourceBlogID && wanted.startsWith(data.sourceBlogID + ":"))
    id = blog.id + wanted.slice(data.sourceBlogID.length);

  const owned = await client.sIsMember(templateKey.blogTemplates(blog.id), id);
  const exists = owned || (await Template.getMetadata(id).catch(() => null));

  if (!exists) {
    notice(
      report,
      "template",
      "The template this site used could not be found, so it uses the template it had before"
    );
    return;
  }

  await Blog.set(blog.id, { template: id });
}

// Restores the export at zipPath (a local file, or { key } for one in the
// bucket) into the blog. Resolves to
// the report: { counts, notices: [{ code, message }], client, lost }.
// Rejects with a RestoreError (code ENOTEMPTY) for a blog which isn't empty,
// an ArchiveError for an archive it can't read, or the error that stopped a
// step.
async function restore(blogID, zipPath, options = {}) {
  const state = options.state || {};
  const save = options.save || (async () => {});
  const onProgress = options.onProgress || function () {};

  let blog = await Blog.get({ id: blogID });

  if (!blog) throw new RestoreError("No blog", "ENOBLOG");

  if (!state.step && !(await isEmpty(blog)))
    throw new RestoreError(
      "This site already has files, so an export can't be restored into it",
      "ENOTEMPTY"
    );

  const archive = await Archive.open(zipPath);
  try {
    const data = await source.read(archive);
    const report = state.report || {
      format: data.format,
      counts: {
        entries: Object.keys(data.entries).length,
        templates: 0,
        assets: 0,
        files: 0,
        directories: 0,
        redirects: 0,
        notFound: 0,
      },
      notices: [],
      client: "",
      lost: data.lost,
    };

    state.report = report;

    let index = Math.max(0, STEPS.indexOf(state.step || STEPS[0]));

    for (; index < STEPS.length; index++) {
      const step = STEPS[index];

      state.step = step;
      await save(state);
      onProgress({ step, report });

      // The steps change the blog, so each reads it afresh
      blog = await Blog.get({ id: blogID });

      if (step === "settings") await restoreSettings(blog, data, report);
      if (step === "templates")
        await restoreTemplates(blog, data, archive, report);
      if (step === "assets") await restoreAssets(blog, data, archive, report);
      if (step === "hints") await restoreHints(blog, data);
      if (step === "folder")
        await restoreFolder(blog, data, archive, state, save, report);
      if (step === "links") await restoreLinks(blog, data, report);
      if (step === "install") await installTemplate(blog, data, report);
      if (step === "done") await Entry.restoreHints.drop(blog.id);
    }

    return report;
  } finally {
    archive.close();
  }
}

module.exports = {
  RestoreError,
  isEmpty,
  restore,
};
