const crypto = require("crypto");
const { posix } = require("path");
const storage = require("../../../storage/folder");
const shouldIgnoreFile = require("../../util/shouldIgnoreFile");
const statusPath = require("../../util/statusPath");
const isRedisUnavailableError =
  require("../../../helper/redisUnavailable").isRedisUnavailableError;
const api = require("../api");
const database = require("../database");
const hashes = require("../util/hashes");
const blobSha = require("../util/blobSha");
const { readFolder, isRegular } = require("./tree");
const { Limiter, Serial } = require("./limit");

// Brings a site's folder to the tip of its branch on GitHub: the one place
// the repository is read into the folder. The push webhook, the hourly check
// and Resync all use it, always with the blog's folder lock held (sync/index.js
// takes it; the hourly check and resync take it themselves).
//
// How it decides what to do:
//
// - Incremental: the site has a last_commit_sha, the tip is a descendant of
//   it (compare says "ahead") and GitHub listed every changed file. The
//   changed paths come from the comparison; the tree at the tip then says
//   what each one is now (a regular file, a link, gone), so a rename, a
//   file that changed back, or a path in a submodule needs no special case.
// - Full: asked for (resync, the hourly check of a recently synced site), no
//   last_commit_sha, or the comparison can't be trusted: GitHub no longer
//   has the old commit, the branch was force pushed (diverged or behind), or
//   the file list was cut off. Every file at the tip is set against every
//   file in the folder: those missing or different are downloaded, local
//   files with no counterpart are removed.
//
// A file is only downloaded when its bytes differ: the blob SHA GitHub gives
// is compared with the folder's copy through util/hashes.js (SHA-1 of the
// bytes -> blob SHA), and when that is not known and the sizes match, with
// the blob SHA computed from the bytes in the folder.
//
// Nothing destructive is done for a source that isn't there. A deleted
// branch, repository or folder, or revoked access, saves an error on the
// record (SOURCE_MISSING, REAUTH_REQUIRED) for the health issues to show and
// leaves the folder alone. An empty repository is not missing: it has no
// files. Nor is a folder missing from the repository while Blot's folder has
// no files: there is nothing to remove, so it is taken for an empty folder.
//
// Nothing is pulled while setup is unfinished (preparing, or SETUP_FAILED):
// it refuses with GITHUB_SETUP_INCOMPLETE, except for setup's own copy. Nor
// while the record is ACCESS_LOST (access.js): GITHUB_ACCESS_LOST.
//
// last_commit_sha is saved only once every change is in the folder and
// queued to build (folder.queue), so a sync that is killed or can't reach
// Redis is repeated by the next. When a file failed it is saved empty
// instead: with no commit to compare from, every later pull, the hourly
// check's included, compares every file until the file is in place, and the
// failure is in each summary for the hourly email.

// GitHub's limit for a blob in the API, and the size Blot syncs
const MAX_FILE_SIZE = 100 * 1024 * 1024;

// How many files are downloaded at once
const MAX_CONCURRENT_DOWNLOADS = 4;

// S3 refuses a key over 1024 bytes (see clients/dropbox/util/constants.js)
const MAX_PATH_BYTES = 1024 - 64;

const AUTH_CODES = ["GITHUB_UNAUTHORIZED", "GITHUB_FORBIDDEN"];

const noop = () => {};

class SourceMissing extends Error {}

function coded(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// Whether err should end the sync rather than count against one file
function isFatal(err, signal) {
  return (
    (signal && signal.aborted) ||
    (err && err.name === "AbortError") ||
    AUTH_CODES.includes(err && err.code) ||
    (err && err.code === "GITHUB_RATE_LIMITED") ||
    isRedisUnavailableError(err)
  );
}

function sha1(bytes) {
  return crypto.createHash("sha1").update(bytes).digest("hex");
}

module.exports = async function pull(blogID, options = {}) {
  const {
    status = noop,
    log = noop,
    signal,
    queue,
    expect,
    full = false,
    // The hourly check passes false: last_sync marks a site as recently
    // synced by a push, which its own walk must not refresh
    stampLastSync = true,
    // Only setup's first copy (setup/transfer.js) passes true: it is the one
    // pull allowed while the setup is unfinished
    setup = false,
  } = options;

  const summary = {
    downloaded: 0,
    removed: 0,
    createdDirs: 0,
    modifiedDuringWalk: 0,
    changedDuringWalk: 0,
    failed: 0,
    firstError: undefined,
    skipped: 0,
  };

  const record = await database.get(blogID);

  if (!record || !record.repo_id) {
    throw coded(
      "GITHUB_NOT_CONNECTED",
      "This site isn't connected to a repository on GitHub yet"
    );
  }

  // Until setup's first copy has finished, Blot's folder may hold the files
  // the person chose to keep, and a pull would remove those GitHub lacks.
  // Checked here, under the folder lock, so every caller is covered: Resync
  // shows the message, the webhook's sync and the hourly check skip the site.
  if (!setup && (record.preparing || record.error === "SETUP_FAILED")) {
    throw coded(
      "GITHUB_SETUP_INCOMPLETE",
      "Finish setting up GitHub before syncing this site"
    );
  }

  // The person who connected the site can no longer push to the repository
  // (access.js): nothing syncs until it is reconnected, and the error stays
  // until then, so the folder is left as it is
  if (record.error === "ACCESS_LOST") {
    throw coded(
      "GITHUB_ACCESS_LOST",
      "The GitHub account that connected this site can no longer push to its repository. Reconnect to sync it."
    );
  }

  if (typeof queue !== "function") throw new TypeError("pull needs queue");

  const check = () => {
    if (signal) signal.throwIfAborted();
  };

  // Stops with an error the person can see on the site's page
  async function stopWith(code) {
    const since =
      record.error === code && record.error_since ? record.error_since : null;
    log("GitHub source problem", code);
    await database.set(blogID, {
      error: code,
      error_since: since || Date.now(),
    });
    return summary;
  }

  try {
    return await run();
  } catch (err) {
    if (signal && signal.aborted) throw err;
    if (err instanceof SourceMissing) return stopWith("SOURCE_MISSING");
    if (AUTH_CODES.includes(err && err.code))
      return stopWith("REAUTH_REQUIRED");
    throw err;
  }

  async function run() {
    const { owner, repo } = record;
    const folderPath = record.path;

    check();

    let token;

    try {
      token = await api.installationToken(record.installation_id, { signal });
    } catch (err) {
      // No installation to mint a token for: the App was uninstalled
      if (err && err.code === "GITHUB_NOT_FOUND") {
        throw coded("GITHUB_UNAUTHORIZED", "The installation is gone");
      }
      throw err;
    }

    const tip = await readTip(token);

    if (
      !full &&
      tip &&
      record.last_commit_sha &&
      tip.sha === record.last_commit_sha
    ) {
      if (record.error) await database.set(blogID, { error: "" });
      log("GitHub: no new commits");
      return summary;
    }

    // The paths a comparison says changed, or null for a full comparison
    let candidates = null;

    if (!full && tip && record.last_commit_sha) {
      candidates = await compare(token, tip);
      if (!candidates) log("GitHub: comparing every file");
    }

    check();

    let remote = new Map();

    if (tip) {
      remote = await readFolder(token, owner, repo, tip.tree_sha, folderPath, {
        signal,
      });
      // The repository is there but not the folder. With files in Blot's
      // folder, the folder was deleted or renamed on GitHub: leave the site
      // alone. With none, there is nothing to lose: it is an empty folder,
      // as for a site set up with a folder nobody has pushed to yet.
      if (!remote) {
        if (await hasLocalFiles())
          throw new SourceMissing("The folder is not in the repository");
        remote = new Map();
      }
    }

    check();

    // What to bring in (regular files only) and what to take out
    const wanted = new Map();
    const removals = [];

    for (const [rel, entry] of remote) {
      if (shouldIgnoreFile(rel)) continue;
      if (candidates && !candidates.has(rel)) continue;

      if (isRegular(entry)) {
        wanted.set(rel, entry);
      } else {
        summary.skipped++;
        status("Skipping " + statusPath(rel) + " (not supported)");
      }
    }

    // A path with no regular file at the tip is no longer in the folder
    if (candidates) {
      for (const rel of candidates) {
        if (shouldIgnoreFile(rel) || wanted.has(rel)) continue;
        if (await storage.exists(blogID, statusPath(rel))) removals.push(rel);
      }
    } else {
      // Compared in Unicode NFC, as the folder stores paths
      // (helper/pathNormalizer): a name GitHub has decomposed would
      // otherwise look missing and its file be removed
      const regular = new Set();
      for (const [rel, entry] of remote) {
        if (isRegular(entry)) regular.add(rel.normalize());
      }

      for await (const path of localFiles()) {
        const rel = path.replace(/^\/+/, "");
        if (shouldIgnoreFile(rel)) continue;
        if (!regular.has(rel.normalize())) removals.push(rel);
      }
    }

    const known = await hashes.load(blogID);
    let complete = false;

    try {
      if (!candidates) status("Syncing");

      const toWrite = await changedFiles(wanted, known);
      const total = removals.length + toWrite.length;

      log(
        "GitHub: " +
          removals.length +
          " to remove, " +
          toWrite.length +
          " to write"
      );

      if (total && typeof expect === "function") await expect(total);

      await apply(token, removals, toWrite, known);

      check();

      // A file that failed leaves no commit saved, so every later pull, the
      // hourly check's included, compares every file until it succeeds
      // (see the top of this file)
      const changes = {
        error: "",
        last_commit_sha: tip && !summary.failed ? tip.sha : "",
      };
      if (stampLastSync) changes.last_sync = Date.now();
      await database.set(blogID, changes);

      complete = !candidates && !summary.failed;
    } finally {
      // Best effort. A walk of every file keeps only the hashes it used.
      await known.save({ complete });
    }

    return summary;
  }

  // The branch's tip, { sha, tree_sha }, or null for an empty repository
  async function readTip(token) {
    const { owner, repo } = record;
    let branch = record.branch;

    try {
      if (!branch) {
        branch = (await api.getRepository(token, owner, repo, { signal }))
          .default_branch;
      }
      return await api.getBranch(token, owner, repo, branch, { signal });
    } catch (err) {
      if (err && err.code === "GITHUB_EMPTY_REPOSITORY") return null;
      if (!err || err.code !== "GITHUB_NOT_FOUND") throw err;
    }

    // Not found: a repository with no commits answers a ref with "empty",
    // anything else is a branch or repository that has gone
    try {
      await api.getRef(token, owner, repo, "heads/" + branch, { signal });
    } catch (err) {
      if (err && err.code === "GITHUB_EMPTY_REPOSITORY") return null;
      if (err && err.code !== "GITHUB_NOT_FOUND") throw err;
    }

    throw new SourceMissing("The repository or its branch is not on GitHub");
  }

  // The folder paths the commits since last_commit_sha changed, or null when
  // the comparison can't be trusted
  async function compare(token, tip) {
    let comparison;

    try {
      comparison = await api.compareCommits(
        token,
        record.owner,
        record.repo,
        record.last_commit_sha,
        tip.sha,
        { signal }
      );
    } catch (err) {
      // The old commit is gone (a force push) or not related to the new one
      if (
        err &&
        (err.code === "GITHUB_NOT_FOUND" || err.code === "GITHUB_UNPROCESSABLE")
      ) {
        return null;
      }
      throw err;
    }

    if (comparison.status !== "ahead" || comparison.files_truncated) {
      return null;
    }

    const paths = new Set();

    for (const file of comparison.files) {
      for (const name of [file.filename, file.previous_filename]) {
        const rel = inside(name);
        if (rel) paths.add(rel);
      }
    }

    return paths;
  }

  // A path in the repository as a path in the site's folder, or null when
  // it is outside it
  function inside(name) {
    if (!name) return null;
    if (!record.path) return name;
    const prefix = record.path + "/";
    return name.startsWith(prefix) ? name.slice(prefix.length) : null;
  }

  // Whether Blot's folder has a file a full comparison would look at
  async function hasLocalFiles() {
    for await (const path of localFiles()) {
      if (!shouldIgnoreFile(path.replace(/^\/+/, ""))) return true;
    }
    return false;
  }

  async function* localFiles() {
    try {
      yield* storage.walk(blogID, "/");
    } catch (err) {
      // A folder with nothing in it yet
      if (err && err.code !== "ENOENT") throw err;
    }
  }

  // The files whose bytes on GitHub differ from the folder's, each
  // { rel, entry, large, directory }, in order. directory: a folder of that
  // name is in the way, to remove before the file is written
  async function changedFiles(wanted, known) {
    const limit = Limiter(MAX_CONCURRENT_DOWNLOADS);
    const items = [...wanted];
    const answers = await Promise.all(
      items.map(([rel, entry]) =>
        limit(async function () {
          check();
          return needsWriting(rel, entry, known);
        })
      )
    );

    return items
      .map((item, i) => [item, answers[i]])
      .filter(([, answer]) => answer)
      .map(([[rel, entry], answer]) => ({
        rel,
        entry,
        large: entry.size > MAX_FILE_SIZE,
        directory: answer === "directory",
      }));
  }

  async function needsWriting(rel, entry, known) {
    const path = statusPath(rel);
    let stat;

    try {
      stat = await storage.stat(blogID, path, { sha1: true });
    } catch (err) {
      if (err && err.code === "ENOENT") return true;
      throw err;
    }

    if (stat.isDirectory) return "directory";

    // Too large to sync: a placeholder already there is as it should be
    if (entry.size > MAX_FILE_SIZE) return !stat.placeholder;
    if (stat.placeholder) return true;

    const remembered = known.get(stat.sha1);

    if (remembered) return !String(entry.sha).startsWith(remembered);

    if (stat.size !== entry.size) return true;

    // Same size and nothing remembered: work out its blob SHA from the bytes
    const sha = blobSha(await storage.read(blogID, path));
    known.set(stat.sha1, sha);
    return sha !== entry.sha;
  }

  // Git has no empty directories, so a file's directories go with the last file
  // in them. Left behind, one in Templates/ keeps a deleted template alive.
  async function removeEmptyDirectories(path) {
    for (
      let directory = posix.dirname(path);
      directory !== "/" && directory !== ".";
      directory = posix.dirname(directory)
    ) {
      try {
        if ((await storage.listNames(blogID, directory)).length) return;
        await storage.rmdir(blogID, directory);
      } catch (err) {
        // Already gone, with the directories above it still to check
        if (err.code !== "ENOENT") throw err;
      }
    }
  }

  // Removes, then downloads (up to four at once, written one at a time).
  // Each path is queued to build just before its change is made in the
  // folder, not after: once the bytes are in place a later pull finds them
  // unchanged and would never queue them, so a queue write that failed
  // after the change would leave it unbuilt for good. Queueing first is
  // safe because builds need the folder lock, which this sync holds.
  async function apply(token, removals, toWrite, known) {
    for (const rel of removals) {
      check();
      const path = statusPath(rel);
      status("Removing " + path);

      await queueChange(path);

      try {
        await storage.remove(blogID, path);
        await removeEmptyDirectories(path);
        summary.removed++;
      } catch (err) {
        if (isFatal(err, signal)) throw err;
        failed(err);
        status("Couldn't remove " + path);
      }
    }

    const limit = Limiter(MAX_CONCURRENT_DOWNLOADS);
    const publish = Serial();
    let stopped = false;

    const downloads = toWrite.map((item) =>
      limit(async function () {
        if (stopped) return { cancelled: true };
        try {
          return { result: await write(token, item, known, publish) };
        } catch (err) {
          return { error: err };
        }
      })
    );

    try {
      for (let i = 0; i < toWrite.length; i++) {
        const { rel } = toWrite[i];
        const outcome = await downloads[i];
        const path = statusPath(rel);

        check();

        if (outcome.error) {
          if (isFatal(outcome.error, signal)) throw outcome.error;
          failed(outcome.error);
          status("Couldn't download " + path);
        }
        // Otherwise queued as it was written (write)
      }
    } finally {
      stopped = true;
      await Promise.all(downloads);
    }
  }

  // Resolves to "written", or "skipped" for a file left out (a placeholder
  // is written for one that is too large)
  async function write(token, item, known, publish) {
    const { rel, entry, large, directory } = item;
    const path = statusPath(rel);

    check();

    if (Buffer.byteLength(path, "utf8") > MAX_PATH_BYTES) {
      summary.skipped++;
      status("Skipping " + path + " (name too long)");
      return "skipped";
    }

    if (large) {
      summary.skipped++;
      status("Skipping " + path + " (too large)");
      await publish(async function () {
        await replace(path, directory);
        await storage.writePlaceholder(blogID, path, {
          code: "SYNC_TOO_LARGE",
          size: entry.size,
          limit: MAX_FILE_SIZE,
        });
      });
      return "placeholder";
    }

    status("Downloading " + path);

    const bytes = await api.getBlob(
      token,
      record.owner,
      record.repo,
      entry.sha,
      { signal }
    );

    await publish(async function () {
      await replace(path, directory);
      await storage.write(blogID, path, bytes);
    });

    known.set(sha1(bytes), entry.sha);
    summary.downloaded++;
    return "written";
  }

  // Queues a path about to be written, first removing a folder in its way:
  // the folder refuses a write over a directory (EISDIR)
  async function replace(path, directory) {
    check();
    await queueChange(path);
    if (directory) await storage.remove(blogID, path);
  }

  async function queueChange(path) {
    check();
    await queue(path, { since: "github-pushed" });
  }

  function failed(err) {
    summary.failed++;
    if (summary.firstError === undefined) {
      summary.firstError = (err && err.message) || String(err);
    }
    log("GitHub: file failed", err);
  }
};

module.exports.MAX_FILE_SIZE = MAX_FILE_SIZE;
