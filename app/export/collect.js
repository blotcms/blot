const client = require("../models/client");
const Blog = require("../models/blog");
const Entry = require("../models/entry");
const Redirects = require("../models/redirects");
const notFoundKey = require("../models/404/key");
const entryKey = require("../models/entry/key");
const templateKey = require("../models/template/key");
const getAllViews = require("../models/template/getAllViews");
const Package = require("../models/template/package");

// Fields of the blog's hash which describe this one site, not its settings:
// a restore gives the new site its own. accessVersion goes with the
// password, which an export never holds (#3207): a restored site starts
// public rather than asking for a password nobody can enter
const NOT_SETTINGS = [
  "id",
  "owner",
  "cacheID",
  "status",
  "isDisabled",
  "accessVersion",
];

// Entries are read this many at a time: whole entries hold their HTML
const ENTRY_BATCH = 50;

const SCAN_COUNT = 1000;

// The blog's settings: the fields of its hash which scheme.js declares, as
// stored (not Blog.extend's decoration), minus NOT_SETTINGS
async function settings(blogID) {
  const hash = await client.hGetAll(Blog.key.info(blogID));

  if (!hash || !Object.keys(hash).length) throw new Error("No blog");

  const blog = Blog.serial.de(hash);
  const result = {};

  for (const name of Object.keys(Blog.scheme.TYPE)) {
    if (NOT_SETTINGS.includes(name)) continue;
    if (blog[name] !== undefined) result[name] = blog[name];
  }

  return result;
}

// [{ from, to }] in the order they are matched
async function redirects(blogID) {
  const list = await Redirects.list(blogID);
  return list.map(({ from, to }) => ({ from, to }));
}

// { log: [{ url, at }] oldest first, ignored: [url] }
async function notFound(blogID) {
  const [log, ignored] = await Promise.all([
    client.zRangeWithScores(notFoundKey.everything(blogID), 0, -1),
    client.sMembers(notFoundKey.ignore(blogID)),
  ]);

  return {
    log: log.map(({ value, score }) => ({ url: value, at: Number(score) })),
    ignored: ignored.sort(),
  };
}

// Every url key of the blog, as { url: entryID }. The url keys of former
// permalinks are kept after an entry's URL changes, so old links resolve.
async function urlKeys(blogID) {
  const prefix = entryKey.url(blogID, "");
  const result = {};
  let cursor = "0";

  do {
    const reply = await client.scan(cursor, {
      MATCH: prefix + "*",
      COUNT: SCAN_COUNT,
    });

    cursor = String(reply.cursor);

    if (reply.keys.length) {
      const values = await client.mGet(reply.keys);

      reply.keys.forEach((name, i) => {
        if (typeof values[i] === "string")
          result[name.slice(prefix.length)] = values[i];
      });
    }
  } while (cursor !== "0");

  return result;
}

// { <path>: { guid, created, updated, dateStamp, contentHash, url,
// formerURLs } } for every entry which isn't deleted: what a rebuild from the
// folder can't recover. An undated entry takes its date from created, and
// guid identifies it to feed readers and comment services.
async function entries(blogID) {
  const ids = await client.zRange("blog:" + blogID + ":all", 0, -1);
  const result = {};
  const pathByID = {};

  for (let i = 0; i < ids.length; i += ENTRY_BATCH) {
    const batch = await Entry.get(blogID, ids.slice(i, i + ENTRY_BATCH));

    for (const entry of batch) {
      if (!entry || entry.deleted || typeof entry.path !== "string") continue;

      pathByID[entry.id] = entry.path;
      result[entry.path] = {
        guid: entry.guid,
        created: entry.created,
        updated: entry.updated,
        dateStamp: entry.dateStamp,
        contentHash: entry.contentHash,
        url: entry.url,
        formerURLs: [],
      };
    }
  }

  const urls = await urlKeys(blogID);

  for (const url of Object.keys(urls).sort()) {
    const path = pathByID[urls[url]];
    if (path === undefined || result[path].url === url) continue;
    result[path].formerURLs.push(url);
  }

  return result;
}

// A slug or view name which is safe as one segment of a path in the zip
function safeName(name) {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !/[/\\\0]/.test(name)
  );
}

// [{ id, slug, name, description, localEditing, package, views: [{ name,
// content }] }] for every template the blog owns. A local-editing template's
// views and package.json are in the blog's folder (Templates/<slug>), which
// the restore builds them from, so only its listing is carried here.
async function templates(blogID) {
  const ids = (await client.sMembers(templateKey.blogTemplates(blogID))).sort();
  const result = [];

  for (const id of ids) {
    let views, metadata;

    try {
      ({ views, metadata } = await getAllViews(id));
    } catch (err) {
      if (err.code === "ENOENT") continue;
      throw err;
    }

    if (!metadata || metadata.owner !== blogID || !safeName(metadata.slug))
      continue;

    const template = {
      id: metadata.id,
      slug: metadata.slug,
      name: metadata.name,
      description: metadata.description || "",
      localEditing: !!metadata.localEditing,
    };

    if (!template.localEditing) {
      template.package = Package.generate(blogID, metadata, views);
      template.views = Object.keys(views)
        .filter(safeName)
        .sort()
        .map((name) => ({ name, content: views[name].content || "" }));
    }

    result.push(template);
  }

  return result;
}

// Everything about a blog which lives in Redis and a restore carries over
module.exports = async function collect(blogID) {
  const [
    settingsData,
    redirectsData,
    notFoundData,
    entriesData,
    templatesData,
  ] = await Promise.all([
    settings(blogID),
    redirects(blogID),
    notFound(blogID),
    entries(blogID),
    templates(blogID),
  ]);

  return {
    settings: settingsData,
    redirects: redirectsData,
    notFound: notFoundData,
    entries: entriesData,
    templates: templatesData,
  };
};

module.exports.safeName = safeName;
module.exports.NOT_SETTINGS = NOT_SETTINGS;
