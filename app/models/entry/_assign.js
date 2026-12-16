const Blog = require("../blog");
const ensure = require("../../helper/ensure");
const debug = require("debug")("blot:entry:assign");
const redis = require("../client");
const pathIndex = require("../entries/pathIndex");
const sweepExpiredDeleted = require("../entries/sweepExpiredDeleted");
const clfdate = require("../../helper/clfdate");

const model = require("./model");

const ALL = "all";
const ENTRIES = "entries";
const DRAFTS = "drafts";
const SCHEDULED = "scheduled";
const PAGES = "pages";
const DELETED = "deleted";
const CREATED = "created";

const lists = [
  "all",
  "created",
  "entries",
  "drafts",
  "scheduled",
  "pages",
  "deleted",
];

module.exports = async function (blogID, entry) {
  ensure(blogID, "string").and(entry, model);

  const multi = redis.multi();

  function add(list, score) {
    // By default, are sorted by date stamp
    // which is the entry's publish date
    if (score === undefined) score = entry.dateStamp;

    const key = listKey(blogID, list);

    // Currently this is a normalized
    // version of the entry's path.
    const value = entry.id;

    ensure(list, "string").and(score, "number").and(value, "string");

    // Blot uses redis' sorted sets to
    // create lists of entries.
    multi.zAdd(key, { score, value });

    if (list === ENTRIES) {
      multi.zAdd(pathIndex.lexKey(blogID), { score: 0, value });
    }
  }

  function drop(list) {
    const key = listKey(blogID, list);
    const value = entry.id;

    ensure(list, "string").and(value, "string");

    multi.zRem(key, value);

    if (list === ENTRIES) {
      multi.zRem(pathIndex.lexKey(blogID), value);
    }
  }

  // There is a list of every entry that Blot knows
  // about for this blog. This includes deleted entries etc...
  add(ALL, entry.created);

  // There is a list of every deleted entry, again sorted
  // by creation date for catching file renames.
  // Perhaps it should be entry.updated?
  // There is also a list of every entry sorted by creation
  // date for catching renames.
  if (entry.deleted) {
    add(DELETED, Date.now());
    drop(CREATED);
  } else {
    drop(DELETED);
    add(CREATED, entry.created);
  }

  // Only show entry on list of blog posts
  // if it is neither on the menu/page, scheduled
  // for future publication, deleted or a draft.
  const visible = !(
    entry.menu ||
    entry.scheduled ||
    entry.page ||
    entry.deleted ||
    entry.draft
  );

  if (visible) {
    add(ENTRIES);
  } else {
    drop(ENTRIES);
  }

  if (entry.page) {
    add(PAGES);
  } else {
    drop(PAGES);
  }

  if (entry.draft) {
    add(DRAFTS);
  } else {
    drop(DRAFTS);
  }

  if (entry.scheduled) {
    add(SCHEDULED);
  } else {
    drop(SCHEDULED);
  }

  await multi.exec();

  // Any write to a blog clears out ids whose deleted entry has since
  // expired, so they don't linger in "all"/"deleted" until the next
  // Fix(). A failure here only delays that cleanup, so it shouldn't
  // fail the write.
  try {
    await sweepExpiredDeleted(blogID);
  } catch (err) {
    console.error(
      clfdate(),
      blogID.slice(0, 12),
      "Error sweeping expired deleted entries",
      err
    );
  }

  if (entry.menu) {
    await addToMenu(blogID, entry);
  } else {
    await dropFromMenu(blogID, entry);
  }
};

async function addToMenu(blogID, entry) {
  ensure(blogID, "string").and(entry, "object");

  const newLink = {
    label: entry.title,
    url: entry.url,
    metadata: entry.metadata,
    id: entry.id,
  };

  const blog = await Blog.get({ id: blogID });

  if (!blog) throw new Error("Blog not found");

  const menu = blog.menu;

  if (!menu || !menu.length) {
    await Blog.set(blogID, { menu: [newLink] });
    return;
  }

  for (let i = 0; i < menu.length; i++) {
    if (menu[i].id == entry.id || menu[i].url === entry.url) {
      menu[i] = newLink;
      await Blog.set(blogID, { menu: menu });
      return;
    }
  }

  menu.push(newLink);
  await Blog.set(blogID, { menu: menu });
}

// Removes the entry from the list of links in the header
async function dropFromMenu(blogID, entry) {
  ensure(blogID, "string").and(entry, "object");

  const debugEntry = debug.bind(this, "Blog:", blogID, "Entry:", entry.path);

  debugEntry("removing from menu");

  const blog = await Blog.get({ id: blogID });

  if (!blog || !blog.menu || !blog.menu.length) {
    debugEntry("this blog does not have a menu");
    return;
  }

  // clone the menu
  let menu = blog.menu.slice();

  menu = menu.filter(function (item) {
    return item.id !== entry.id;
  });

  if (menu.length === blog.menu.length) {
    debugEntry("Warning! Did not find this on the menu");
  } else {
    debugEntry("Was removed from the menu!");
  }

  try {
    await Blog.set(blogID, { menu: menu });
  } catch (errors) {
    // Blog.set rejects with validation errors keyed by field, but a failed
    // Redis write arrives as an Error with no .menu property.
    debugEntry("error saving menu:", errors);
    throw errors.menu || errors;
  }

  debugEntry("updated menu!");
}

function listKey(blogID, list) {
  ensure(blogID, "string").and(list, "string");

  if (lists.indexOf(list) === -1)
    throw "There is no valid list with prefix " + list;

  return "blog:" + blogID + ":" + list;
}
