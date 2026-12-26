const ensure = require("../../helper/ensure");
const model = require("./model");
const redis = require("../client");
const guid = require("../../helper/guid");
const clfdate = require("../../helper/clfdate");
const debug = require("debug")("blot:entry:set");
const get = require("./get");
const codec = require("./codec");
const key = require("./key");
const restoreHints = require("./restoreHints");
const setUrl = require("./_setUrl");
const Candidates = setUrl.Candidates;
const Blog = require("../blog");
const isEqual = require("lodash").isEqual;

// Queue items
const rebuildDependencyGraph = require("./_rebuildDependencyGraph");
const backlinksToUpdate = require("./_backlinksToUpdate");
const waitingBacklinks = require("./_waitingBacklinks");
const updateTagList = require("../tags").set;
const addToSchedule = require("./scheduled");
const notifyDrafts = require("./_notifyDrafts");
const assignToLists = require("./_assign");
const { DELETED_ENTRY_TTL_SECONDS } = require("../entries/sweepExpiredDeleted");
const serialByKey = require("./serialByKey");
const guard = require("../../storage/folder/guard");

// One blog's saves run one at a time in this process, each from its first
// read to the last linked entry's backlinks. A save reads shared state and
// writes it back later: the url keys (_setUrl.js claims a url it has just
// seen free), the blog's menu (_assign.js), other entries' backlinks (read
// by _backlinksToUpdate.js, written by the save of each linked entry) and,
// when two saves of one entry overlap, the entry itself. Queueing the whole
// save, rather than each of those steps, keeps every save's result the same
// as if the saves had been made one after another. The save is Redis round
// trips only, a few milliseconds, while the build before it takes far
// longer, so a sync can build several files at once and still queue here.
//
// This is not a lock between processes. A sync holds the blog's folder lock
// and calls Entry.set from the process which holds it, so saves within a
// sync are all queued here. Saves from elsewhere (a scheduled entry's
// publication, a rebuild started from the dashboard's settings) can still
// overlap with a sync in another process, as they could before.
const queue = serialByKey();

// Set is a private method which takes any valid
// properties in the updates param and then overwrites those.
// Also updates entry properties which affect data stored
// elsewhere such as created date, permalink etc..
//
// Resolves to { changed }. Rejects with the error that stopped the save.
async function set(blogID, path, updates) {
  ensure(blogID, "string").and(path, "string").and(updates, "object");

  return queue(blogID, function () {
    return save(blogID, path, updates);
  });
}

// The save itself, run inside the blog's queue. It updates linked entries by
// calling itself, not set(), which would wait for this save to finish.
//
// A save from a sync whose folder lock was seized or lost throws before it
// writes anything (storage/folder/guard.js), so it can't overwrite what the
// lock's new holder stores.
async function save(blogID, path, updates) {
  const entryKey = key.entry(blogID, path);

  guard.check(blogID);

  debug("set", blogID, path);

  // Get the entry stored against this ID. A failed read is not a new entry:
  // carrying on would overwrite the stored one, and the caller (e.g. a
  // scheduled publish) needs the Redis error.
  let entry = await get(blogID, path);

  // What is stored now, to tell the caller whether this set changed it.
  // Compared as data, not as a string: a stored entry's keys are in the
  // order its build produced them, a re-read one's in Entry's.
  const stored = entry ? JSON.parse(JSON.stringify(entry)) : null;

  // Create an empty object if new entry
  entry = entry || {};

  const previousPermalink = entry.permalink;

  // So an entry that stops being scheduled (drafted, deleted) cancels its alarm
  const wasScheduled = !!entry.scheduled;

  const previousInternalLinks = entry.internalLinks
    ? entry.internalLinks.slice()
    : [];

  const previousDependencies = entry.dependencies
    ? entry.dependencies.slice()
    : [];

  const previousUrl = entry.url;

  // Overwrite any updates to the entry
  for (const i in updates) entry[i] = updates[i];

  const dateStampWasRemoved = entry.dateStampWasRemoved;

  if (dateStampWasRemoved) {
    delete entry.dateStamp;
  }

  if (entry.guid === undefined) entry.guid = "entry_" + guid();

  // This is for new entries
  if (entry.created === undefined) {
    entry.created = Date.now();
  }

  if (entry.dateStamp === undefined) {
    entry.dateStamp = entry.created;
  }

  // Defaults for fields a build doesn't always set: backlinks come only
  // from other entries' saves, and contentHash is missing when hashing the
  // source failed. Kept for new entries, not only old ones.
  if (entry.dependencies === undefined) entry.dependencies = [];
  if (entry.backlinks === undefined) entry.backlinks = [];
  if (entry.internalLinks === undefined) entry.internalLinks = [];
  if (!entry.metadata || typeof entry.metadata !== "object")
    entry.metadata = {};
  if (!entry.exif || typeof entry.exif !== "object") entry.exif = {};
  if (typeof entry.contentHash !== "string") entry.contentHash = "";

  entry.scheduled = entry.dateStamp > Date.now();

  delete entry.dateStampWasRemoved;

  // Draft entries should not be in the
  // menu or scheduled list
  if (entry.draft) {
    entry.menu = entry.page = entry.scheduled = false;
  }

  // Scheduled entries should not be in the menu
  if (entry.scheduled) {
    entry.menu = entry.page = false;
  }

  // Deleted entries not be in the menu,
  // drafts folder or scheduled list
  if (entry.deleted) {
    entry.menu = entry.page = entry.draft = entry.scheduled = false;
  }

  debug("set", blogID, path, "calling setUrl");

  // A rejection here should be pretty serious (i.e. issue with DB)
  // A restore's hint for a new entry: the url it had on the site it came from
  const hint = stored
    ? undefined
    : await restoreHints.get(blogID, path).catch(() => undefined);

  const result = await setUrl(blogID, entry, {
    prefer: hint && hint.url,
  });
  const url = result.url;
  const conflictingEntryPath = result.conflictingEntryPath;

  debug("set", blogID, path, "setUrl returned", url);

  // URL will be an empty string for
  // drafts, scheduled entries and deleted entries
  entry.url = url;

  const blog = await Blog.get({ id: blogID });

  if (!blog) throw new Error("Blog not found");

  // Skip dependency tracking for deleted entries
  // to preserve entry.permalink for backlink removal
  if (!entry.deleted) {
    const firstCandidateList = Candidates(blog, entry);
    const firstCandidate = firstCandidateList && firstCandidateList[0];
    const dependenciesProvided = Array.isArray(updates.dependencies);
    const baseDependencies = dependenciesProvided
      ? updates.dependencies.slice()
      : previousDependencies.slice();

    const deduplicated =
      !!conflictingEntryPath &&
      !!firstCandidate &&
      url &&
      url !== firstCandidate;

    if (deduplicated) {
      if (entry.dependencies.indexOf(conflictingEntryPath) === -1) {
        entry.dependencies.push(conflictingEntryPath);
      }
    }

    const previousUrlWasDeduped = previousUrl && /-\d+$/.test(previousUrl);
    const reclamation =
      !!firstCandidate && !!previousUrlWasDeduped && url === firstCandidate;

    if (reclamation) {
      entry.dependencies = entry.dependencies.filter(function (dependency) {
        const wasPrevious = previousDependencies.indexOf(dependency) > -1;
        const inBase = baseDependencies.indexOf(dependency) > -1;

        if (!dependenciesProvided) {
          return !(
            previousUrlWasDeduped && dependency === conflictingEntryPath
          );
        }

        return !(wasPrevious && !inBase);
      });
    }
  }

  // Posts can link to a URL before there is an entry at it
  if (!entry.deleted && entry.url && entry.url !== previousUrl) {
    const waiting = await waitingBacklinks(blogID, entry);
    entry.backlinks = Array.from(new Set(entry.backlinks.concat(waiting)));
  }

  // Ensures entry has all the
  // keys it should have and no more
  ensure(entry, model, true);

  const json = JSON.stringify(entry);
  const value = codec.encode(entry);

  // Again, as the lock may have been lost during the reads above
  guard.check(blogID);

  // Store the entry
  if (entry.deleted) {
    // The entry's current permalink key (the url it had before this save,
    // since setUrl gives a deleted entry none) expires with the entry, so it
    // doesn't outlive it. Only if it points at this entry: another entry may
    // have claimed the url since. Keys for older urls are redirects and stay.
    const permalinkKey = previousUrl ? key.url(blogID, previousUrl) : null;
    const ownsPermalink =
      permalinkKey && (await redis.get(permalinkKey)) === entry.id;

    const multi = redis
      .multi()
      .set(entryKey, value)
      .expire(entryKey, DELETED_ENTRY_TTL_SECONDS);

    if (ownsPermalink) multi.expire(permalinkKey, DELETED_ENTRY_TTL_SECONDS);

    const replies = await multi.exec();

    if (!replies[1])
      throw new Error("Failed to set expiration for deleted entry");
  } else {
    // setUrl's SET of the permalink key cleared any TTL it had, so a file
    // re-added within the day has a permanent permalink again
    await redis.set(entryKey, value);
    await redis.persist(entryKey);
  }

  // These all start at once and run in parallel. updateTagList is first.
  const queue = [
    updateTagList(blogID, entry),
    assignToLists(blogID, entry),
    rebuildDependencyGraph(blogID, entry, previousDependencies),
  ];

  // Arms the publication alarm, or cancels it when a scheduled entry
  // becomes a draft or is deleted. Other saves skip the Redis round
  // trip.
  if (entry.scheduled || wasScheduled) queue.push(addToSchedule(blogID, entry));

  if (entry.draft) queue.push(notifyDrafts(blogID, entry));

  const results = await Promise.all(queue);

  const tagsChanged = !!(results[0] && results[0].changed);

  const changes = await backlinksToUpdate(
    blogID,
    entry,
    previousInternalLinks,
    previousPermalink,
    previousUrl
  );

  // An object of linked entry path -> backlinks
  const backlinksMoved = Object.keys(changes).length > 0;

  if (backlinksMoved)
    console.log(clfdate(), blogID.slice(0, 12), "updating backlinks:", path);

  // The linked entries are updated one at a time: each is a save like any
  // other, which can move the menu or a url claim, so two at once would race
  // inside the queue. A failure to update one is logged and doesn't fail
  // this save.
  for (const linkedEntryPath of Object.keys(changes)) {
    console.log(
      clfdate(),
      blogID.slice(0, 12),
      "    - linked entry:",
      linkedEntryPath
    );

    try {
      await save(blogID, linkedEntryPath, {
        backlinks: changes[linkedEntryPath],
      });
    } catch (err) {
      console.log(
        clfdate(),
        blogID.slice(0, 12),
        "    - error updating linked entry:",
        linkedEntryPath
      );
      console.log(err);
    }
  }

  if (entry.deleted) {
    console.log(clfdate(), blogID.slice(0, 12), "delete", path);
  } else {
    console.log(clfdate(), blogID.slice(0, 12), "update", path);
  }

  // changed: false when the stored entry is exactly as
  // it was, no other entry's backlinks moved and no tag
  // data changed, so nothing a render reads differs
  return {
    changed:
      backlinksMoved || tagsChanged || !isEqual(stored, JSON.parse(json)),
  };
}

module.exports = set;
