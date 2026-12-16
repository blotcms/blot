const Entries = require("../models/entries");
const Entry = require("../models/entry");
const Blog = require("../models/blog");
const clfdate = require("../helper/clfdate");
const DateStamp = require("../build/prepare/dateStamp");

const { isDraft } = require("./update/drafts");

const RENAME_PERIOD = 1000 * 30; // 30 seconds

// Pairs entries created and deleted recently, so a moved file keeps its URL,
// guid and created date. options.startedAt (ms) is when the sync began: a
// created entry that was not built in the last 30 seconds, or has no match
// among the deletions of the last 30 seconds, is matched against every
// deletion since 30 seconds before the sync began, but strictly.
module.exports = async function renames(blogID, options) {
  const now = Date.now();
  const recentAfter = now - RENAME_PERIOD;
  let wideAfter = recentAfter;

  if (options && typeof options.startedAt === "number")
    wideAfter = Math.min(recentAfter, options.startedAt - RENAME_PERIOD);

  const renames = {};

  const createdEntries = await Entries.getCreated(blogID, wideAfter);

  // filter out deleted entries without guids
  const hasGuid = function (entry) {
    return entry.guid;
  };

  const wideDeleted = (await Entries.getDeleted(blogID, wideAfter)).filter(
    hasGuid
  );
  const recentDeleted =
    wideAfter === recentAfter
      ? wideDeleted
      : (await Entries.getDeleted(blogID, recentAfter)).filter(hasGuid);

  const used = new Set();
  const baseName = function (path) {
    return String(path).split("/").pop().toLowerCase();
  };

  createdEntries.forEach(function (createdEntry) {
    let deletedEntry;
    const isRecent = createdEntry.created >= recentAfter;

    if (isRecent) {
      const unused = recentDeleted.filter(function (entry) {
        return !used.has(entry.path);
      });

      // ensure we only detect entries of the same size
      // if the size is defined and non-zero
      const sameSize = unused.filter(function (entry) {
        return entry.size && entry.size === createdEntry.size;
      });

      const sameTitle = unused.filter(function (entry) {
        return entry.title === createdEntry.title;
      });

      if (sameSize.length === 1) deletedEntry = sameSize[0];
      else if (sameTitle.length === 1) deletedEntry = sameTitle[0];
    }

    if (!deletedEntry) {
      const candidates = wideDeleted.filter(function (entry) {
        return (
          !used.has(entry.path) &&
          entry.size &&
          entry.size === createdEntry.size &&
          (entry.title === createdEntry.title ||
            baseName(entry.path) === baseName(createdEntry.path))
        );
      });

      if (candidates.length === 1) deletedEntry = candidates[0];
    }

    if (!deletedEntry) return;

    used.add(deletedEntry.path);

    renames[createdEntry.path] = {
      createdEntry: createdEntry,
      deletedEntry: deletedEntry,
    };
  });

  if (!Object.keys(renames).length) return;

  // The created entry was built (and its dateStamp computed) before
  // this rename was detected, so a date-only metadata value couldn't
  // yet be compared against the file's true original creation time -
  // that only becomes available below, via deletedEntry.created. Once
  // we know it, we can recompute the dateStamp exactly as a normal
  // rebuild would. Loading the blog here is best-effort: if it fails,
  // we simply skip that recomputation and fall through to prior
  // behaviour.
  let blog;

  try {
    blog = await Blog.get({ id: blogID });
  } catch (err) {}

  for (const rename of Object.values(renames)) {
    const createdEntry = rename.createdEntry;
    const deletedEntry = rename.deletedEntry;
    const updates = {
      url: deletedEntry.url,
      guid: deletedEntry.guid,
    };

    // If the deleted entry did not have a path specified
    // in its path or its metadata (which we determine by
    // comparing its publish dateStamp with the time it was
    // created on blot) if the new created entry is the same
    // then set the publish dateStamp for the created entry
    // to the publish date of the deleted entry. I amended
    // this logic to fix a bug caused by renaming x.jpg to
    // 2018_10_06.jpg. The newly specified date was clobbered.
    if (
      deletedEntry.dateStamp === deletedEntry.created &&
      createdEntry.dateStamp === createdEntry.created
    ) {
      updates.dateStamp = deletedEntry.dateStamp;
    }

    let draft;

    try {
      draft = await isDraft(blogID, deletedEntry.path);
    } catch (err) {
      draft = undefined;
    }

    // if the deleted entry was a draft, we reset the created date
    // otherwise we use the old created date of the renamed file
    if (!draft) {
      updates.created = deletedEntry.created;

      // Recompute the dateStamp now that the entry's true created
      // date is known, unless the legacy check above already
      // decided it.
      if (updates.dateStamp === undefined && blog) {
        const recomputed = DateStamp(
          blog,
          createdEntry.path,
          createdEntry.metadata,
          updates.created
        );

        if (recomputed !== undefined) updates.dateStamp = recomputed;
      }
    }

    console.log(clfdate(), blogID.slice(0, 12), "rename", deletedEntry.path);

    console.log(clfdate(), blogID.slice(0, 12), "----->", createdEntry.path);

    // we need to remove the guid of the deleted entry
    // so it is only renamed once
    await Entry.set(blogID, createdEntry.path, updates);
    await Entry.set(blogID, deletedEntry.path, { guid: "" });
  }
};
