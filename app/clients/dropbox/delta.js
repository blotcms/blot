const debug = require("debug")("blot:clients:dropbox:delta");
const retry = require("./util/retry");
const waitForErrorTimeout = require("./util/waitForErrorTimeout");
const isDotfileOrDotfolder = require("./util/constants").isDotfileOrDotfolder;
const folder = require("../../storage/folder");
const pathNormalizer = require("../../helper/pathNormalizer");
const Path = require("path");
const clfdate = require("../../helper/clfdate");

const prefix = () => clfdate() + " Dropbox: Delta: ";

function normalizeRelativePath(path) {
  return (path || "").replace(/^\/+/, "");
}

// Keeps the entries inside the blog folder, whose path on Dropbox is
// blogDisplayPath (none when the blog is the whole of the folder Blot has
// access to), and adds each one's relative_path. Used by delta and by its
// count, so both decide alike which entries are changes.
function scopeEntries(entries, blogDisplayPath) {
  if (!blogDisplayPath) {
    return entries.map(function (entry) {
      entry.relative_path = normalizeRelativePath(entry.path_display);
      return entry;
    });
  }

  const blogPath = blogDisplayPath.replace(/\/+$/, "");

  // Dropbox can return stale/mismatched casing in delta paths
  // after a case-only rename (e.g. SiteA -> SITEA).
  const blogPathLower = blogPath.toLowerCase();
  const blogPrefixLower = (blogPath + "/").toLowerCase();

  return entries
    .filter(function (entry) {
      // Compare case-insensitively so we still scope entries to
      // the correct folder when Dropbox casing lags behind.
      const entryPathLower = (entry.path_display || "").toLowerCase();

      return (
        entryPathLower.startsWith(blogPrefixLower) &&
        entryPathLower !== blogPathLower
      );
    })
    .map(function (entry) {
      entry.relative_path = normalizeRelativePath(
        entry.path_display.slice(blogPath.length)
      );
      return entry;
    });
}

function withoutDotfiles(entries) {
  return entries.filter(function (entry) {
    return !isDotfileOrDotfolder(entry.relative_path);
  });
}

// The blog paths ("/a/b") of everything inside a local folder, parents before
// their contents. A folder which can't be read has nothing listed.
async function listDescendantPaths(blogID, relativePath) {
  const results = [];

  try {
    for await (const path of folder.walk(blogID, relativePath, {
      directories: true,
    })) {
      results.push(path);
    }
  } catch (err) {}

  return results;
}

function listDropboxFolderEntries(client, path) {
  return client
    .filesListFolder({
      path: path,
      include_deleted: false,
      recursive: false,
    })
    .then(function (response) {
      let entries = response.result.entries || [];
      let cursor = response.result.cursor;
      let hasMore = response.result.has_more;

      function next() {
        if (!hasMore) return Promise.resolve(entries);
        return client
          .filesListFolderContinue({ cursor: cursor })
          .then(function (nextResponse) {
            entries = entries.concat(nextResponse.result.entries || []);
            cursor = nextResponse.result.cursor;
            hasMore = nextResponse.result.has_more;
            return next();
          });
      }

      return next();
    });
}

async function injectCaseOnlyDeletes(entries, blogID, client) {
  console.log(
    prefix(),
    "Checking for case-only renames in",
    entries.length,
    "entries"
  );

  const normalizeRelativePathForComparison = function (relativePath) {
    return (relativePath || "").replace(/^\/+/, "").toLowerCase();
  };

  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];

    if (!entry || (entry[".tag"] !== "file" && entry[".tag"] !== "folder")) {
      continue;
    }

    if (!entry.relative_path || !entry.path_display) {
      continue;
    }

    // The path as storage/folder resolves it: NFC, and ".." kept inside
    const localRelativePath = Path.posix.resolve(
      "/",
      pathNormalizer(entry.relative_path)
    );
    const parentDir = Path.posix.dirname(localRelativePath);
    const targetName = Path.posix.basename(localRelativePath);
    const targetLower = targetName.toLowerCase();

    let localEntries;

    try {
      localEntries = await folder.listNames(blogID, parentDir);
    } catch (err) {
      // Sometimes the case returned in path_display / relative_path
      // is inconsistent with the true path on Dropbox. So we
      // use case-sensitive path to find the parent directory.
      if (err.code === "ENOENT") {
        try {
          console.log(
            "Parent directory does not exist, trying case-sensitive path"
          );
          const resolvedPath = await folder.resolveCaseInsensitive(
            blogID,
            Path.dirname(entry.relative_path)
          );
          localEntries = await folder.listNames(blogID, resolvedPath);
        } catch (err2) {
          // The folder is often just not on disk yet because its delta has not
          // been applied, so an expected miss gets one line and no stack.
          if (err2 && err2.code === "ENOENT") {
            console.log(
              prefix(),
              "Local directory not found with case-sensitive path:",
              err2.message
            );
          } else {
            console.log(
              prefix(),
              "Error reading local directory with case-sensitive path:",
              err2
            );
          }
          continue;
        }
      } else {
        console.log(prefix(), "Error reading local directory:", err);
        continue;
      }
    }

    const existingName = localEntries
      .map(function (localEntry) {
        return localEntry.name;
      })
      .find(function (name) {
        return name.toLowerCase() === targetLower && name !== targetName;
      });

    if (!existingName) {
      console.log(prefix(), "No case-only rename detected for entry");
      continue;
    }

    let dropboxParent = Path.posix.dirname(entry.path_display);
    if (dropboxParent === "/" || dropboxParent === ".") {
      dropboxParent = "";
    }

    let dropboxEntries;

    try {
      dropboxEntries = await listDropboxFolderEntries(client, dropboxParent);
    } catch (err) {
      debug("Error listing Dropbox folder for case-only rename", err);
      continue;
    }

    const newName = entry.name || Path.posix.basename(entry.path_display);
    const newEntry = dropboxEntries.find(function (item) {
      return item.name === newName;
    });
    const oldEntry = dropboxEntries.find(function (item) {
      return item.name === existingName;
    });

    if (!newEntry || oldEntry) {
      console.log(
        prefix(),
        "Could not find new or old entry in Dropbox folder"
      );
      continue;
    }

    if (newEntry[".tag"] !== entry[".tag"]) {
      console.log(
        prefix(),
        "New entry type does not match original entry type"
      );
      continue;
    }

    const relativeParent = Path.posix.dirname(entry.relative_path);
    let oldRelativePath;

    if (relativeParent === ".") {
      oldRelativePath = existingName;
    } else if (relativeParent === "/") {
      oldRelativePath = "/" + existingName;
    } else {
      oldRelativePath = Path.posix.join(relativeParent, existingName);
    }

    const deleteExists = function (relativePath) {
      const normalized = normalizeRelativePathForComparison(relativePath);
      return entries.some(function (item) {
        return (
          item &&
          item[".tag"] === "deleted" &&
          item.relative_path &&
          normalizeRelativePathForComparison(item.relative_path) === normalized
        );
      });
    };

    if (deleteExists(oldRelativePath)) {
      console.log(prefix(), "Delete entry for case-only rename already exists");
      continue;
    }

    const oldPathDisplay = dropboxParent
      ? Path.posix.join(dropboxParent, existingName)
      : "/" + existingName;

    console.log(
      prefix(),
      "Injecting case-only delete for",
      oldRelativePath,
      "alongside",
      entry.relative_path
    );
    entries.splice(index, 0, {
      ".tag": "deleted",
      path_display: oldPathDisplay,
      relative_path: oldRelativePath,
    });

    if (entry[".tag"] === "folder") {
      const shouldPrefixSlash = entry.relative_path[0] === "/";

      const descendantPaths = await listDescendantPaths(
        blogID,
        oldRelativePath
      );
      const descendantDeletes = [];

      for (const descendantPath of descendantPaths) {
        const relativePathNoLeadingSlash = descendantPath.slice(1);

        const relativePath = shouldPrefixSlash
          ? "/" + relativePathNoLeadingSlash
          : relativePathNoLeadingSlash;

        if (deleteExists(relativePath)) {
          continue;
        }

        const pathDisplay = dropboxParent
          ? Path.posix.join(dropboxParent, relativePathNoLeadingSlash)
          : "/" + relativePathNoLeadingSlash;

        descendantDeletes.push({
          ".tag": "deleted",
          path_display: pathDisplay,
          relative_path: relativePath,
        });
      }

      if (descendantDeletes.length) {
        entries.splice(index + 1, 0, ...descendantDeletes);
        index += descendantDeletes.length;
      }
      // Skip past the original entry (which is now at index + 1 after parent delete insertion)
      index++;
      continue;
    }

    // For non-folder case, skip past the original entry (which is now at index + 1 after parent delete insertion)
    index++;
  }

  return entries;
}

// The goal of this function is to retrieve a list of changes made
// to the blog folder inside a user's Dropbox folder. We add a new
// property relative_path to each change. This property refers to
// the path the change relative to the folder for this blog.
module.exports = function delta(client, folderID, blogID) {
  async function get(cursor) {
    const requests = [];

    if (cursor) {
      // We pass in a tag which tells Dropbox what we know
      // to be the previous state of a user's folder
      // so we don't get everything every time...
      requests.push(client.filesListFolderContinue({ cursor: cursor }));
    } else {
      // Dropbox likes root as empty string,
      // so if there is no folder ID this is fine
      // We obviously want to know about removed files
      // We want to know about changes anywhere in the folder
      requests.push(
        client.filesListFolder({
          path: folderID,
          include_deleted: true,
          recursive: true,
        })
      );
    }

    // folderID will be an empty string if the blog is set up as
    // root directory of the folder to which Blot has access.
    if (folderID) {
      // The reason we look up the metadata for the blog's folder
      // is to make sure we can filter the list of all changes to
      // only those made to the blog folder. We pass the ID instead
      // of the folder path because the user may rename the folder.
      requests.push(client.filesGetMetadata({ path: folderID }));
    }

    try {
      try {
        const results = await Promise.all(requests);
        const result = results[0].result;

        if (results[1]) {
          result.path_display = results[1].result.path_display;
        }

        // Filter entries to only those changes applied
        // to the blog folder and compute the relative
        // path of each change inside the blog folder.
        result.entries = scopeEntries(result.entries, result.path_display);

        try {
          result.entries = await injectCaseOnlyDeletes(
            result.entries,
            blogID,
            client
          );
        } catch (err) {
          debug("Error checking for case-only renames", err);
        }

        result.entries = withoutDotfiles(result.entries);

        return result;
      } catch (err) {
        // Handle 429 Errors from Dropbox which ask us
        // to wait a certain number of seconds before retrying
        await waitForErrorTimeout(err);
      }
    } catch (err) {
      let message;

      // Professional programmers wrote this SDK
      // Anyway, reset typically means the folder
      // has moved and we need to reset the cursor
      // and sync from scratch.
      if (err.error && err.error.error && err.error.error[".tag"] === "reset") {
        cursor = "";
        return get(cursor);
      }

      // Determine the error message to pass back
      // to sync. We might show this to the user.
      if (err.status === 409) {
        message = "Your folder no longer exists";
      } else {
        message = "Failed to fetch changes from Dropbox";
      }

      const error = new Error(message);
      error.status = err.status || 400;

      throw error;
    }
  }

  // One page of changes after cursor, with Dropbox's own wait on a 429
  async function page(cursor) {
    try {
      return (await client.filesListFolderContinue({ cursor })).result;
    } catch (err) {
      await waitForErrorTimeout(err);
    }
  }

  const fetchPage = retry(page);

  // How many changes are on the pages after cursor, as delta would return
  // them (less the case-only deletes it injects), without keeping them. The
  // cursor is only read from, never stored: the sync fetches the same pages
  // again with delta. blogDisplayPath is result.path_display of the page the
  // cursor came from. Checks signal before each page.
  async function count(cursor, blogDisplayPath, signal) {
    let total = 0;
    let hasMore = true;

    while (hasMore) {
      if (signal) signal.throwIfAborted();
      const result = await fetchPage(cursor);
      total += withoutDotfiles(
        scopeEntries(result.entries || [], blogDisplayPath)
      ).length;
      cursor = result.cursor;
      hasMore = result.has_more;
    }

    return total;
  }

  const fetchDelta = retry(get);
  fetchDelta.count = count;
  return fetchDelta;
};
