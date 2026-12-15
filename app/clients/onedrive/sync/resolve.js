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

function sameEntry(a, b) {
  return (
    !!a &&
    !!b &&
    a.n === b.n &&
    a.p === b.p &&
    (a.d || 0) === (b.d || 0) &&
    a.h === b.h &&
    a.s === b.s
  );
}

// IDs of everything in the map whose parents lead to one of the given IDs
// (not the IDs themselves). Parent cycles end the walk.
function descendantsOf(items, ids) {
  const targets = ids instanceof Set ? ids : new Set(ids);
  const memo = new Map();

  function inside(id) {
    const seen = new Set();
    const chain = [];
    let current = id;
    let result = false;

    for (;;) {
      if (memo.has(current)) {
        result = memo.get(current);
        break;
      }
      if (seen.has(current)) break;
      seen.add(current);
      chain.push(current);
      const entry = items.get(current);
      if (!entry || entry.p === undefined) break;
      if (targets.has(entry.p)) {
        result = true;
        break;
      }
      current = entry.p;
    }

    for (const each of chain) memo.set(each, result);
    return result;
  }

  const found = [];
  for (const id of items.keys()) {
    if (!targets.has(id) && inside(id)) found.push(id);
  }
  return found;
}

// Map(path -> { id, dir, hash, size }) of every item whose parents lead to
// rootID. Items outside the folder, orphans whose parent is unknown, items in
// a parent cycle and anything with an ignored name in its path are left out.
// Should two items come out at the same path, the first in the map wins.
function listing(items, rootID) {
  const paths = new Map();
  const NONE = null;

  function pathOf(id) {
    if (paths.has(id)) return paths.get(id);

    const chain = [];
    const seen = new Set();
    let current = id;
    let base = NONE;

    for (;;) {
      if (current === rootID) {
        base = "";
        break;
      }
      if (paths.has(current)) {
        base = paths.get(current);
        break;
      }
      // A cycle, or a parent that isn't in the map
      if (seen.has(current) || !items.has(current)) break;
      seen.add(current);
      chain.push(current);
      current = items.get(current).p;
      if (current === undefined) break;
    }

    // Resolve the chain from the top down
    for (let i = chain.length - 1; i >= 0; i--) {
      const entry = items.get(chain[i]);
      const name = typeof entry.n === "string" ? entry.n.normalize() : "";
      if (base === NONE || !name || name.includes("/")) base = NONE;
      else base = base + "/" + name;
      paths.set(chain[i], base);
    }

    return paths.has(id) ? paths.get(id) : NONE;
  }

  const result = new Map();

  for (const [id, entry] of items) {
    if (id === rootID) continue;
    const path = pathOf(id);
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
// itself (rootID) is not in the map: rootDeleted says it was deleted, and
// rootName gives its name if the delta has it. An item whose parent is not
// known yet is kept: its parent may come later, and listing() leaves it out
// until then.
//
// Resolves to { items, changed: Map(id -> entry), removed: Set(id) }, where
// changed and removed are what items.save needs to bring the stored map up
// to date.
function applyDelta(items, deltaItems, rootID) {
  const next = new Map(items);
  const latest = new Map();
  let rootDeleted = false;
  let rootName = null;

  for (const item of deltaItems || []) {
    if (!item || !item.id) continue;
    // Moved to the end, so that the order is that of last occurrences
    latest.delete(item.id);
    latest.set(item.id, item);
  }

  const deleted = new Set();
  const touched = new Set();

  for (const [id, item] of latest) {
    if (id === rootID) {
      if (item.deleted || item["@removed"]) rootDeleted = true;
      else if (item.name) rootName = item.name;
      continue;
    }

    const entry = entryOf(item);

    if (!entry) {
      deleted.add(id);
      next.delete(id);
      continue;
    }

    next.set(id, entry);
    touched.add(id);
  }

  // Whatever is still inside a deleted folder is gone with it. An item
  // moved out of the folder in the same delta has its new parent by now.
  if (deleted.size) {
    for (const id of descendantsOf(next, deleted)) {
      next.delete(id);
      touched.delete(id);
      deleted.add(id);
    }
  }

  const changed = new Map();
  for (const id of touched) {
    const entry = next.get(id);
    if (!sameEntry(entry, items.get(id))) changed.set(id, entry);
  }

  const removed = new Set();
  for (const id of deleted) if (items.has(id)) removed.add(id);

  return { items: next, changed, removed, rootDeleted, rootName };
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
    if (entry.id) oldByID.set(entry.id, path);
  }
  for (const [path, entry] of newListing) {
    if (entry.id) newByID.set(entry.id, path);
  }

  // Whether the item at this old path is still in OneDrive as the same kind
  const persists = (path) => {
    const entry = oldListing.get(path);
    if (!entry.id || !newByID.has(entry.id)) return false;
    return newListing.get(newByID.get(entry.id)).dir === entry.dir;
  };

  // Removes: what is gone from OneDrive. A path OneDrive has again, as a
  // new item of the same kind, is kept, and its bytes compared below.
  const initialRemoves = [];
  for (const path of [...oldListing.keys()].sort(shallowestFirst)) {
    if (persists(path)) continue;
    const entry = oldListing.get(path);
    const now = newListing.get(path);
    const reused =
      now && now.dir === entry.dir && !(now.id && oldByID.has(now.id));
    if (!reused) initialRemoves.push(path);
  }

  // Candidate moves: an ID at another path, of the same kind
  const candidates = [];
  for (const [id, from] of oldByID) {
    const to = newByID.get(id);
    if (!to || to === from || !persists(from)) continue;
    candidates.push({ id, from, to });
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
    for (const [path, entry] of state) if (entry.id) where.set(entry.id, path);

    moves = [];
    let pending = explicit;

    // A move whose destination is taken waits for the others, which may
    // free it (a -> b after b -> c). What still waits once nothing moves is
    // blocked: a swap, or a destination OneDrive took from something else.
    for (;;) {
      const waiting = [];

      for (const move of pending) {
        const current = where.get(move.id);

        // Gone with a removed folder: it is downloaded below instead
        if (current === undefined || current === move.to) continue;

        const taken =
          state.has(move.to) ||
          within(move.to, current) ||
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
          if (entry.id) where.set(entry.id, target);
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

module.exports = {
  entryOf,
  listing,
  applyDelta,
  diff,
  descendantsOf,
};
