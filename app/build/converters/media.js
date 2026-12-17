const fs = require("fs-extra");
const hash = require("../../helper/hash");
const clfdate = require("../../helper/clfdate");
const assets = require("../../storage/assets");
const s3 = require("../../storage/s3");
const { check } = require("../../storage/folder/guard");
const references = require("../../storage/sweep/references");
const Entry = require("../../models/entry");
const { removePointingAt } = require("../../storage/sweep/assetsCache");

// Where the docx, odt and rtf converters put the images pandoc extracts from
// a document: _assets/<md5 of the document's path>/<SHA-1 of its bytes>/,
// keeping pandoc's own names below that (media/ for docx, Pictures/ for odt).
// The same bytes always convert to the same directory, and changed bytes to a
// new one, so a file under a URL is never overwritten: a conversion cut off
// part way (a deploy gives each process 25 seconds) can't leave old and new
// images mixed under the URLs the CDN caches. Documents converted before this
// have their images directly in _assets/<md5>/ (media/, Pictures/, or rtf's
// files), which keep working until removeOlder deletes them.
//
// app/sync/update/removeConvertedAssets.js deletes all of _assets/<md5>/ when
// the document is removed or renamed.

const DAY = 24 * 60 * 60 * 1000;
const DELETE_BATCH = 1000;

// The name of a versioned directory: the SHA-1 of the document's bytes
const VERSION = /^[a-f0-9]{40}$/;

function directory(path, contentHash) {
  return "_assets/" + hash(path) + "/" + contentHash;
}

// Writes pandoc's media ([{ name, data }]) into the directory and commits it
async function write(blogID, assetDir, media) {
  if (!media.length) return;

  for (let i = 0; i < media.length; i++) {
    await fs.outputFile(
      assets.path(blogID, assetDir, media[i].name),
      media[i].data
    );
  }
  await assets.commit(blogID, assetDir);
}

// Deletes what earlier conversions of the document at path left in
// _assets/<md5>/: every object outside the directory named current (the
// conversion's own) which was last modified over a day ago, so a page or the
// proxy's cached copy still linking an older image keeps working for a day,
// and whose directory the document's own saved entry doesn't mention.
// Objects are deleted by exact key, never by prefix. Resolves to the number
// of objects deleted. now is for specs.
//
// Called once the conversion's own directory is committed, before its entry
// is saved, so the entry still links the previous conversion's directory and
// that one is kept. Only this path's conversions link its versioned
// directories (docx, odt and rtf results are not cached), so the entry is
// all that needs reading for those. The layout before them (media/,
// Pictures/, rtf's files directly in _assets/<md5>/) may also be linked by
// another entry: a copy of a document used to be linked into the first
// copy's directory. So it goes only once no live entry, template or the
// blog's settings mention it, which is read only when some of it is old
// enough to go.
async function removeOlder(blogID, path, current, now) {
  now = now || Date.now();

  const parent = "_assets/" + hash(path);
  const prefix = blogID + "/" + parent + "/";
  const own = current ? current.slice(parent.length + 1) : null;
  const old = new Map(); // child of parent -> keys of its old objects

  for await (const entry of s3.listEntries(prefix)) {
    const rest = entry.key.slice(prefix.length);
    const child = rest.split("/")[0];

    if (!child || child === own) continue;
    if (!entry.modified || now - entry.modified.getTime() <= DAY) continue;

    if (!old.has(child)) old.set(child, []);
    old.get(child).push(entry.key);
  }

  // Nothing old enough: no need to read what's linked
  if (!old.size) return 0;

  // Each "_assets/<md5>/<child>" mentioned (parent is all hex and "_/")
  const pattern = new RegExp("/(" + parent + ")/([^/\"'\\s?#)\\\\]+)", "g");

  // The document's entry, or its folder post's (build/index.js)
  const { findMultiFolder } = require("../index");
  const multi = findMultiFolder(path);
  const ids = multi ? [path, multi.entryPath] : [path];
  const linked = new Set();

  for (const entry of await Entry.get(blogID, ids))
    if (entry) references.referencesIn(entry, linked, pattern);

  for (const child of old.keys())
    if (linked.has(parent + "/" + child)) old.delete(child);

  // The layout before versioned directories, which another entry may link
  const legacy = Array.from(old.keys()).filter((child) => !VERSION.test(child));

  if (legacy.length) {
    const used = await references.inUse(blogID, pattern);

    for (const child of legacy)
      if (used.has(parent + "/" + child)) old.delete(child);
  }

  const doomed = [].concat(...old.values());

  if (!doomed.length) return 0;

  // A sync whose folder lock was lost deletes nothing (folder/guard.js)
  check(blogID);

  // So that no cached result links what's about to go
  await removePointingAt(blogID, new Set([hash(path)]));

  for (let i = 0; i < doomed.length; i += DELETE_BATCH)
    await s3.deleteKeys(doomed.slice(i, i + DELETE_BATCH));

  return doomed.length;
}

// removeOlder for a conversion, which goes on if it fails: the files left
// are deleted by a later conversion, or with the document
async function tidy(blogID, path, current) {
  try {
    await removeOlder(blogID, path, current);
  } catch (err) {
    console.error(
      clfdate(),
      blogID,
      path,
      "Error removing older converted media",
      err
    );
  }
}

module.exports = { directory, write, removeOlder, tidy };
