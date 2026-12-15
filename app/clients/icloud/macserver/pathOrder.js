// A blog's actions run several at a time (see limiters.js), but two changes
// to one path, or to a folder and something inside it, must reach Blot in the
// order they happened: an upload overtaken by an older removal of the same
// file deletes it from Blot, and a file can't be pushed into a folder before
// the folder's removal has gone through. takeTurn() hands out turns in the
// order it is called; a turn is ready once every earlier, unfinished turn on
// the same path, an ancestor or a descendant has finished.
//
// Paths are compared without case and in one Unicode form, as the disk
// compares them: a rename from "Post.md" to "post.md" is a removal and an
// upload of what Blot treats as the same file.

const blogs = new Map(); // blogID -> { at, under, pending, unsent }

// Changes a directory walk has counted but not yet handed to performAction,
// per blog (see reserve)
const reserved = new Map(); // blogID -> number

const keyOf = (path) =>
  path
    .normalize("NFC")
    .toLowerCase()
    .replace(/^\/+|\/+$/g, "");

// "a/b/c" -> ["a/b", "a"]
const ancestorsOf = (key) => {
  const ancestors = [];
  for (let i = key.lastIndexOf("/"); i > 0; i = key.lastIndexOf("/", i - 1))
    ancestors.push(key.slice(0, i));
  return ancestors;
};

const addTo = (map, key, turn) => {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(turn);
};

const removeFrom = (map, key, turn) => {
  const turns = map.get(key);
  if (!turns) return;
  turns.delete(turn);
  if (!turns.size) map.delete(key);
};

// Returns { ready, done, sending }: wait for ready, act, then call done
// (always, even when the action fails or never ran), or every later turn on
// the path waits for ever. sending() is called as the action's request goes
// to Blot (see pendingHeader).
// options.reservation: the walk which counted this change in advance.
// options.likelyUnchanged: the watcher saw a file whose size and mtime are
// those it last pushed (iCloud evicting or downloading it again), which the
// upload will almost always skip.
const takeTurn = (
  blogID,
  path,
  { reservation, likelyUnchanged = false } = {}
) => {
  const key = keyOf(path);
  const ancestors = ancestorsOf(key);

  if (!blogs.has(blogID))
    blogs.set(blogID, {
      at: new Map(),
      under: new Map(),
      pending: 0,
      unsent: 0,
    });
  const blog = blogs.get(blogID);

  const earlier = [];
  const collect = (turns) => {
    if (turns) for (const turn of turns) earlier.push(turn.finished);
  };
  // Another change to this very path is waiting or running: most often the
  // same change reported twice (the watcher and a folder's walk), which
  // finds nothing left to push
  const duplicate = blog.at.has(key);
  collect(blog.at.get(key));
  for (const ancestor of ancestors) collect(blog.at.get(ancestor));
  collect(blog.under.get(key));

  let finish;
  const turn = {
    finished: new Promise((resolve) => (finish = resolve)),
    since: Date.now(),
  };

  addTo(blog.at, key, turn);
  for (const ancestor of ancestors) addTo(blog.under, ancestor, turn);
  blog.pending++;
  if (reservation) reservation.take();

  // Whether this turn is in blog.unsent: the changes expected to send a
  // request which haven't yet. One likely to send nothing isn't, and counts
  // itself only if it does send. Blot must not be told of more than will
  // come, or its bar waits for them.
  let unsent = !likelyUnchanged && !duplicate;
  if (unsent) blog.unsent++;
  let finished = false;

  // How many of the blog's changes are still to go to Blot, counting this
  // one: the others expected to send a request, and those a walk has
  // counted but not yet reached. A change which has sent its request and is
  // reading the answer is no longer counted; a retry counts itself again.
  const sending = () => {
    const count = blog.unsent + (unsent ? 0 : 1) + (reserved.get(blogID) || 0);
    if (unsent && !finished) {
      unsent = false;
      blog.unsent--;
    }
    return count;
  };

  const done = () => {
    if (finished) return;
    finished = true;
    if (unsent) blog.unsent--;
    removeFrom(blog.at, key, turn);
    for (const ancestor of ancestors) removeFrom(blog.under, ancestor, turn);
    if (--blog.pending === 0 && blogs.get(blogID) === blog)
      blogs.delete(blogID);
    finish();
  };

  return { ready: Promise.all(earlier).then(() => {}), done, sending };
};

// The header Blot reads to show how many changes are left (the progress
// bar's "x of y", app/clients/icloud/routes/site/reportPending.js), for a
// request sent in the turn's name. Nothing without a turn.
const pendingHeader = (turn) =>
  turn ? { "x-blot-pending": String(turn.sending()) } : {};

// A walk of a folder moved or copied in counts what it will push before it
// starts, since it finds the files folder by folder: Blot then shows the
// whole copy's total from its first file. Each change the walk then hands to
// performAction takes one from the count (take), and the walk releases what
// is left once it has handed over everything (release), so a miscount lasts
// only as long as the walk.
const reserve = (blogID, count) => {
  let left = Math.max(0, Math.floor(count) || 0);

  const add = (n) => {
    const total = (reserved.get(blogID) || 0) + n;
    if (total > 0) reserved.set(blogID, total);
    else reserved.delete(blogID);
  };

  add(left);

  return {
    take() {
      if (left <= 0) return;
      left--;
      add(-1);
    },
    release() {
      add(-left);
      left = 0;
    },
  };
};

// for specs
const pendingTurns = (blogID) => blogs.get(blogID)?.pending || 0;
const unsentTurns = (blogID) =>
  (blogs.get(blogID)?.unsent || 0) + (reserved.get(blogID) || 0);

// Every action waiting for its turn or running, for /stats: how many, how
// long the oldest has waited, and the blog with the most. A turn is listed
// once under its own path (blog.at), so this counts each action once.
const backlog = (now = Date.now()) => {
  let pending = 0;
  let oldest = null;
  let busiest = null;
  for (const [blogID, blog] of blogs) {
    pending += blog.pending;
    if (!busiest || blog.pending > busiest.pending)
      busiest = { blogID, pending: blog.pending };
    for (const turns of blog.at.values())
      for (const turn of turns)
        if (oldest === null || turn.since < oldest) oldest = turn.since;
  }
  return {
    pending,
    oldestMs: oldest === null ? 0 : now - oldest,
    busiest: busiest && busiest.pending ? busiest : null,
  };
};

export {
  takeTurn,
  pendingTurns,
  unsentTurns,
  pendingHeader,
  reserve,
  backlog,
  keyOf,
};
