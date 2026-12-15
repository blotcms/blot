const shouldIgnoreFile = require("clients/util/shouldIgnoreFile");

// Pure functions, no I/O: they turn the site's item map (items.js, ID ->
// { n: name, p: parent ID, d: 1 for a folder, h: quickXorHash, s: size })
// into paths, and two path listings into the steps that make Blot's folder
// match OneDrive. sync/index.js runs the steps.
//
// Paths are "/a/b.txt", relative to the site's folder, in Unicode NFC as
// storage/folder stores them.

// The map entry for a driveItem from Graph, or null for something the map
// doesn't keep (a deleted item, a OneNote notebook or other package)
function entryOf(item) {
  if (!item || !item.id || item.deleted || item["@removed"]) return null;
  if (!item.folder && !item.file) return null;

  const entry = {
    n: item.name,
    p: item.parentReference ? item.parentReference.id : undefined,
  };

  if (item.folder) {
    entry.d = 1;
  } else {
    const hashes = item.file.hashes || {};
    if (hashes.quickXorHash) entry.h = hashes.quickXorHash;
    if (typeof item.size === "number") entry.s = item.size;
  }

  return entry;
}

// Personal OneDrive doesn't always give an item's ID in the same case (and
// Microsoft is moving accounts to a new ID format), so IDs are compared by
// this key. The map keeps each ID as Graph last gave it, for requests.
function keyOf(id) {
  return typeof id === "string" ? id.toLowerCase() : id;
}

function sameEntry(a, b) {
  return (
    !!a &&
    !!b &&
    a.n === b.n &&
    keyOf(a.p) === keyOf(b.p) &&
    (a.d || 0) === (b.d || 0) &&
    a.h === b.h &&
    a.s === b.s
  );
}

// The map indexed by ID key: key -> [id, entry]
function indexOf(items) {
  const index = new Map();
  for (const [id, entry] of items) index.set(keyOf(id), [id, entry]);
  return index;
}

// IDs of everything in the map whose parents lead to one of the given IDs
// (not the IDs themselves). Parent cycles end the walk.
function descendantsOf(items, ids) {
  const targets = new Set([...ids].map(keyOf));
  const index = indexOf(items);
  const memo = new Map();

  function inside(key) {
    const seen = new Set();
    const chain = [];
    let current = key;
    let result = false;

    for (;;) {
      if (memo.has(current)) {
        result = memo.get(current);
        break;
      }
      if (seen.has(current)) break;
      seen.add(current);
      chain.push(current);
      const found = index.get(current);
      if (!found || found[1].p === undefined) break;
      const parent = keyOf(found[1].p);
      if (targets.has(parent)) {
        result = true;
        break;
      }
      current = parent;
    }

    for (const each of chain) memo.set(each, result);
    return result;
  }

  const result = [];
  for (const [key, [id]] of index) {
    if (!targets.has(key) && inside(key)) result.push(id);
  }
  return result;
}

// Map(path -> { id, dir, hash, size }) of every item whose parents lead to
// rootID. Items outside the folder, orphans whose parent is unknown, items in
// a parent cycle and anything with an ignored name in its path are left out.
// Should two items come out at the same path, the first in the map wins.
function listing(items, rootID) {
  const root = keyOf(rootID);
  const index = indexOf(items);
  const paths = new Map();
  const NONE = null;

  function pathOf(key) {
    if (paths.has(key)) return paths.get(key);

    const chain = [];
    const seen = new Set();
    let current = key;
    let base = NONE;

    for (;;) {
      if (current === root) {
        base = "";
        break;
      }
      if (paths.has(current)) {
        base = paths.get(current);
        break;
      }
      // A cycle, or a parent that isn't in the map
      if (seen.has(current) || !index.has(current)) break;
      seen.add(current);
      chain.push(current);
      const parent = index.get(current)[1].p;
      if (parent === undefined) break;
      current = keyOf(parent);
    }

    // Resolve the chain from the top down
    for (let i = chain.length - 1; i >= 0; i--) {
      const entry = index.get(chain[i])[1];
      const name = typeof entry.n === "string" ? entry.n.normalize() : "";
      if (base === NONE || !name || name.includes("/")) base = NONE;
      else base = base + "/" + name;
      paths.set(chain[i], base);
    }

    return paths.has(key) ? paths.get(key) : NONE;
  }

  const result = new Map();

  for (const [key, [id, entry]] of index) {
    if (key === root) continue;
    const path = pathOf(key);
    if (path === NONE || !path || result.has(path)) continue;
    if (shouldIgnoreFile(path)) continue;
    result.set(path, {
      id,
      dir: !!entry.d,
      hash: entry.d ? null : entry.h || null,
      size: entry.d ? 0 : typeof entry.s === "number" ? entry.s : null,
    });
  }

  return result;
}

// Applies one delta (every page of it, in order) to a copy of the item map.
// The last occurrence of an item wins. A deleted folder takes everything
// inside it out of the map too, since Graph may not list them. The folder
// itself (rootID) is not in the map: rootSeen says the delta listed it,
// rootDeleted that it was deleted, and rootName gives its name. An item
// whose parent is not known yet is kept: its parent may come later, and
// listing() leaves it out until then.
//
// Resolves to { items, changed: Map(id -> entry), removed: Set(id) }, where
// changed and removed are what items.save needs to bring the stored map up
// to date.
function applyDelta(items, deltaItems, rootID) {
  const root = keyOf(rootID);
  const next = new Map(items);
  // key -> the ID next holds it under
  const held = new Map();
  for (const id of next.keys()) held.set(keyOf(id), id);

  const latest = new Map();
  let rootSeen = false;
  let rootDeleted = false;
  let rootName = null;

  for (const item of deltaItems || []) {
    if (!item || !item.id) continue;
    const key = keyOf(item.id);
    // Moved to the end, so that the order is that of last occurrences
    latest.delete(key);
    latest.set(key, item);
  }

  const deleted = new Set();
  const touched = new Set();

  for (const [key, item] of latest) {
    if (key === root) {
      rootSeen = true;
      if (item.deleted || item["@removed"]) rootDeleted = true;
      else if (item.name) rootName = item.name;
      continue;
    }

    const before = held.get(key);
    if (before !== undefined) next.delete(before);

    const entry = entryOf(item);

    if (!entry) {
      deleted.add(item.id);
      held.delete(key);
      continue;
    }

    next.set(item.id, entry);
    held.set(key, item.id);
    touched.add(item.id);
  }

  // Whatever is still inside a deleted folder is gone with it. An item
  // moved out of the folder in the same delta has its new parent by now.
  if (deleted.size) {
    for (const id of descendantsOf(next, deleted)) {
      next.delete(id);
      touched.delete(id);
    }
  }

  const changed = new Map();
  for (const id of touched) {
    const entry = next.get(id);
    if (!sameEntry(entry, items.get(id))) changed.set(id, entry);
  }

  // Stored under an ID no longer in the map: deleted, or now spelled in
  // another case
  const removed = new Set();
  for (const id of items.keys()) if (!next.has(id)) removed.add(id);

  return { items: next, changed, removed, rootSeen, rootDeleted, rootName };
}

function depth(path) {
  return path.split("/").length;
}

function shallowestFirst(a, b) {
  return depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0);
}

function deepestFirst(a, b) {
  return depth(b) - depth(a) || (a < b ? -1 : a > b ? 1 : 0);
}

function within(path, dir) {
  return path === dir || path.startsWith(dir + "/");
}

function ancestorsOf(path) {
  const parts = path.split("/").slice(1, -1);
  const result = [];
  for (let i = 1; i <= parts.length; i++) {
    result.push("/" + parts.slice(0, i).join("/"));
  }
  return result;
}

// Keeps only the paths no other path in the list contains
function topmost(paths) {
  const sorted = [...new Set(paths)].sort(shallowestFirst);
  const kept = [];
  for (const path of sorted) {
    if (!kept.some((dir) => within(path, dir))) kept.push(path);
  }
  return kept;
}

// The steps which turn Blot's folder from oldListing into newListing, both
// Map(path -> { id, dir, hash, size }). In a full enumeration oldListing is
// Blot's folder as it stands, whose entries have no id (and no hash), so
// there are no moves.
//
//   removes    paths to remove first, deepest first. A folder stands for
//              everything inside it.
//   moves      [{ from, to, id }], to run after the removes, in order. A
//              folder's move carries everything inside it, so what moved with
//              it has no move of its own. from is where the item is once the
//              earlier steps have run.
//   cleanup    paths to remove after the moves (normally none)
//   mkdirs     folders to create, shallowest first
//   downloads  files whose bytes may differ from OneDrive's, shallowest
//              first. A file whose old hash is unknown is listed, for the
//              caller to compare.
//
// A move is only made where its destination is free once the removes and
// earlier moves are done. Otherwise its source is removed and the item
// downloaded afresh: storage's move replaces its destination, and two items
// that swapped names must not overwrite each other.
function diff(oldListing, newListing) {
  const oldByID = new Map();
  const newByID = new Map();

  for (const [path, entry] of oldListing) {
    if (entry.id) oldByID.set(keyOf(entry.id), path);
  }
  for (const [path, entry] of newListing) {
    if (entry.id) newByID.set(keyOf(entry.id), path);
  }

  // Whether the item at this old path is still in OneDrive as the same kind
  const persists = (path) => {
    const entry = oldListing.get(path);
    if (!entry.id || !newByID.has(keyOf(entry.id))) return false;
    return newListing.get(newByID.get(keyOf(entry.id))).dir === entry.dir;
  };

  // Removes: what is gone from OneDrive. A path OneDrive has again, as a
  // new item of the same kind, is kept, and its bytes compared below.
  const initialRemoves = [];
  for (const path of [...oldListing.keys()].sort(shallowestFirst)) {
    if (persists(path)) continue;
    const entry = oldListing.get(path);
    const now = newListing.get(path);
    const reused =
      now && now.dir === entry.dir && !(now.id && oldByID.has(keyOf(now.id)));
    if (!reused) initialRemoves.push(path);
  }

  // Candidate moves: an ID at another path, of the same kind
  const candidates = [];
  for (const [key, from] of oldByID) {
    const to = newByID.get(key);
    if (!to || to === from || !persists(from)) continue;
    candidates.push({ id: newListing.get(to).id, key, from, to });
  }

  // A move that only follows its folder's move is not a move of its own
  const byFrom = new Map(candidates.map((move) => [move.from, move]));
  const explicit = candidates.filter(({ from, to }) => {
    const ancestors = ancestorsOf(from).reverse();
    for (const ancestor of ancestors) {
      const parent = byFrom.get(ancestor);
      if (parent) return to !== parent.to + from.slice(ancestor.length);
    }
    return true;
  });
  explicit.sort((a, b) => shallowestFirst(a.from, b.from));

  let removes = topmost(initialRemoves);
  let moves, state;

  // Simulate the removes and moves. A move whose destination is taken has
  // its source added to the removes, which changes what later moves find,
  // so the simulation runs again. Each run adds a remove, so it ends.
  for (;;) {
    state = new Map();
    for (const [path, entry] of oldListing) {
      if (!removes.some((dir) => within(path, dir))) state.set(path, entry);
    }

    const where = new Map();
    for (const [path, entry] of state)
      if (entry.id) where.set(keyOf(entry.id), path);

    moves = [];
    let pending = explicit;

    // A move whose destination is taken waits for the others, which may
    // free it (a -> b after b -> c). What still waits once nothing moves is
    // blocked: a swap, or a destination OneDrive took from something else.
    for (;;) {
      const waiting = [];

      for (const move of pending) {
        const current = where.get(move.key);

        // Gone with a removed folder: it is downloaded below instead
        if (current === undefined || current === move.to) continue;

        // A destination is also taken when an earlier move put something
        // inside it, making it a folder the state lists only by its contents
        const taken =
          state.has(move.to) ||
          within(move.to, current) ||
          [...state.keys()].some((path) => within(path, move.to)) ||
          ancestorsOf(move.to).some(
            (dir) => state.has(dir) && !state.get(dir).dir
          );

        if (taken) {
          waiting.push(move);
          continue;
        }

        const shifted = [];
        for (const [path, entry] of state) {
          if (within(path, current)) shifted.push([path, entry]);
        }
        for (const [path] of shifted) state.delete(path);
        for (const [path, entry] of shifted) {
          const target = move.to + path.slice(current.length);
          state.set(target, entry);
          if (entry.id) where.set(keyOf(entry.id), target);
        }

        moves.push({ from: current, to: move.to, id: move.id });
      }

      if (!waiting.length || waiting.length === pending.length) {
        pending = waiting;
        break;
      }
      pending = waiting;
    }

    if (!pending.length) break;

    // Remove the first blocked item where it was, and simulate again
    removes = topmost(removes.concat(pending[0].from));
  }

  const cleanup = [];
  const mkdirs = [];
  const downloads = [];

  for (const path of [...newListing.keys()].sort(shallowestFirst)) {
    const now = newListing.get(path);
    const there = state.get(path);

    if (now.dir) {
      if (there && !there.dir) cleanup.push(path);
      if (!there || !there.dir) mkdirs.push(path);
      continue;
    }

    if (there && there.dir) cleanup.push(path);
    if (!there || there.dir || !there.hash || there.hash !== now.hash) {
      downloads.push(path);
    }
  }

  // Anything left where OneDrive has nothing
  for (const path of state.keys()) {
    if (!newListing.has(path)) cleanup.push(path);
  }

  return {
    removes: removes.sort(deepestFirst),
    moves,
    cleanup: topmost(cleanup).sort(deepestFirst),
    mkdirs,
    downloads,
  };
}

// The removals in paths (deepest first, a folder standing for everything
// inside it), rewritten so that none takes a path of listing for which
// keep(path) is true: a folder holding such a path is not removed, and its
// other contents are removed one by one instead.
function spare(paths, listing, keep) {
  const kept = [...listing.keys()].filter(keep);
  const children = new Map();
  for (const path of listing.keys()) {
    const parent = path.slice(0, path.lastIndexOf("/")) || "/";
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(path);
  }

  const result = [];
  const visit = (path) => {
    if (keep(path)) return;
    if (!kept.some((each) => each.startsWith(path + "/"))) {
      result.push(path);
      return;
    }
    for (const child of children.get(path) || []) visit(child);
  };

  for (const path of paths) visit(path);
  return result.sort(deepestFirst);
}

module.exports = {
  keyOf,
  spare,
  entryOf,
  listing,
  applyDelta,
  diff,
  descendantsOf,
};
