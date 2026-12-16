const folder = require("../../storage/folder");
const guard = require("../../storage/folder/guard");
const persistError = require("./util/persistError");
const { SOURCES, isRetryable } = require("./util/classifyError");
const items = require("./items");
const { listing, descendantsOf } = require("./sync/resolve");

const database = () => require("./database");
const Graph = (...args) => require("./util/graph")(...args);

const ATTEMPTS = 3;

async function retry(fn) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= ATTEMPTS || !isRetryable(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
    }
  }
}

// "/a/b.txt" as resolve.listing spells paths
function normalize(path) {
  const trimmed = String(path || "")
    .split("/")
    .filter(Boolean)
    .join("/");
  return ("/" + trimmed).normalize();
}

// "/a b/c" -> "/a%20b/c", for a Graph path address (items/{id}:/a/b:)
function encodePath(path) {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

// Removes a file or folder for Blot, inside the caller's lock: OneDrive
// first, then Blot's folder, so a failure in OneDrive leaves Blot's copy
// alone. The item comes out of the item map with everything inside it, so
// the delta which echoes the removal finds nothing to do.
async function remove(blogID, path) {
  const account = await database().get(blogID);

  if (!account || !account.folder_id) {
    throw new Error("This site is not connected to OneDrive");
  }

  let graph;

  try {
    graph = await Graph(blogID);
  } catch (err) {
    await persistError(blogID, err, SOURCES.AUTH).catch(() => {});
    throw err;
  }

  try {
    const map = await items.load(blogID);
    const listed = listing(map, account.folder_id);
    const wanted = normalize(path);
    let found = listed.get(wanted);

    // OneDrive ignores case, so a path spelled differently names the same item
    if (!found) {
      for (const [each, entry] of listed) {
        if (each.toLowerCase() === wanted.toLowerCase()) {
          found = entry;
          break;
        }
      }
    }

    // A disconnect has stopped the sync this runs in (sync/seize.js): its
    // removal from Blot's folder below would be refused, so leave OneDrive
    guard.check(blogID);

    if (found) {
      await graph.delete(found.id);
      const gone = [found.id, ...descendantsOf(map, [found.id])];
      await items.save(blogID, new Map(), gone);
    } else if (wanted !== "/") {
      // Not in the map (it may be behind OneDrive): remove it by path
      try {
        await graph.request(
          "DELETE",
          `/me/drive/items/${encodeURIComponent(account.folder_id)}:${encodePath(wanted)}:`
        );
      } catch (err) {
        if (!err || err.status !== 404) throw err;
      }
    }

    await folder.remove(blogID, path);
  } catch (err) {
    await persistError(blogID, err, SOURCES.APPLY).catch(() => {});
    throw err;
  }
}

module.exports = (blogID, path) => retry(() => remove(blogID, path));
