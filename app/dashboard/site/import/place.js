const crypto = require("crypto");
const fs = require("fs-extra");
const { join, relative, sep, posix } = require("path");
const client = require("../../../models/client");
const Entry = require("../../../models/entry");
const folder = require("../../../storage/folder");
const blogFolder = require("../../../clients/folder");
const sync = require("../../../sync");
const urlNormalizer = require("../../../helper/urlNormalizer");
const shouldIgnoreFile = require("../../../clients/util/shouldIgnoreFile");
const lifecycle = require("./lifecycle");
const destinations = require("./destination");

// Adds a finished import's files (its output/ directory, which result.zip was
// made from) to a folder inside the site's folder (#3189). The ZIP is never
// touched, so it can still be downloaded whatever happens here.
//
// Before anything is written, the import is checked against the folder:
//   - a file already at a path the import needs, with other bytes, or a file
//     where the import needs a folder, or a folder where it needs a file
//   - a post whose Link: is an address one of the site's posts already has
// Any of these stops it, with nothing written, as "waiting" (the conflicts
// page asks the person). Run again with mode "skip", it leaves out every post
// with a conflict, its images included.
//
// A file already there with the same bytes counts as added, so running this
// again after a deploy stopped it carries on where it got to: there is no
// cursor. It runs under the import's lease, with its own cancel marker
// (lifecycle.js), so cancelling it never cancels the import or its ZIP.
//
// The files are written through the site's client (clients/folder.js) in
// syncs of BATCH files and queued for the build queue, which builds them and
// shows progress in the sync pill. A client that writes many files as one
// change (Git: one commit) gets the whole import in one sync, unless the
// import is larger than ONCE_BYTES: then one commit for each ONCE_BYTES,
// under the Git store's limit on one commit (app/clients/git/store).
//
// What happened is in placement.json beside the import:
//   { path, state, total, added, skipped, ignored, conflicts, error }
// state: running, waiting, done, failed or cancelled. A running placement
// whose lease has lapsed was stopped (a deploy), and can be run again.

const BATCH = 100;
const ONCE_BYTES = 1024 * 1024 * 1024;
const URL_CHUNK = 500;
const LOCK_RETRIES = 8;
const MARKER = "placement-cancelled.txt";
const STATE_FILE = "placement.json";
const CONFLICTS_FILE = "conflicts.json";
// What a run that skipped conflicts left out, for the person to see
const SKIPPED_FILE = "skipped.json";

class PlaceError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code || "EPLACE";
  }
}

function sha1Of(path) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha1");
    fs.createReadStream(path)
      .on("error", reject)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")));
  });
}

const key = (name) => name.normalize("NFC").toLowerCase();

// Every file of the output, grouped by post: a directory holding a post.txt
// is one group with everything in it, any other file is a group of its own.
// rel is the file's path inside output/, with forward slashes.
async function manifest(outputDirectory) {
  const files = [];

  async function walk(dir) {
    for (const name of (await fs.readdir(dir)).sort()) {
      const path = join(dir, name);
      if ((await fs.stat(path)).isDirectory()) await walk(path);
      else
        files.push({
          from: path,
          rel: relative(outputDirectory, path).split(sep).join("/"),
        });
    }
  }

  await walk(outputDirectory);

  // A post with images is a directory holding its post.txt and the images
  // (helper/write.js); a post without is a file, which may itself be called
  // post.txt (the slug "post"), in a directory of other posts such as Pages.
  // So a directory is a post's only when post.txt is its one text file and
  // no other post's directory is inside it.
  const isText = (rel) => /\.(txt|md|html?)$/i.test(rel);
  const candidates = new Set(
    files
      .filter((file) => posix.basename(file.rel) === "post.txt")
      .map((file) => posix.dirname(file.rel))
      .filter((dir) => dir !== ".")
  );
  const postDirectories = new Set(
    [...candidates].filter(
      (dir) =>
        !files.some(
          (file) =>
            posix.dirname(file.rel) === dir &&
            posix.basename(file.rel) !== "post.txt" &&
            isText(file.rel)
        ) && ![...candidates].some((other) => other.startsWith(dir + "/"))
    )
  );

  const groups = new Map();
  let ignored = 0;

  for (const file of files) {
    if (shouldIgnoreFile("/" + file.rel)) {
      ignored++;
      continue;
    }

    let id = file.rel;
    for (let dir = posix.dirname(file.rel); dir !== ".";) {
      if (postDirectories.has(dir)) id = dir;
      dir = posix.dirname(dir);
    }

    if (!groups.has(id)) groups.set(id, { id, files: [] });
    groups.get(id).files.push(file);
  }

  for (const group of groups.values()) {
    const text =
      group.files.find((file) => posix.basename(file.rel) === "post.txt") ||
      (group.files.length === 1 && /\.txt$/i.test(group.files[0].rel)
        ? group.files[0]
        : null);
    if (text) {
      group.text = text;
      group.link = await linkOf(text.from);
    }
  }

  return { groups: [...groups.values()], ignored };
}

// The Link: in a post's metadata (insert_metadata.js writes it first), as the
// build turns it into the entry's address (_setUrl.js), or null
async function linkOf(path) {
  const head = (await fs.readFile(path, "utf8")).slice(0, 4096);

  for (const line of head.split("\n")) {
    if (!line.trim()) break;
    const match = /^link:\s*(.+)$/i.exec(line.trim());
    if (!match || match[1].includes("://")) continue;
    let url = urlNormalizer(match[1].trim());
    try {
      url = decodeURI(url);
    } catch (e) {
      // as _setUrl.js: kept as it is
    }
    return url && url !== "/" ? url : null;
  }

  return null;
}

// Reads directories of the site's folder once each, for one check
function listings(blogID) {
  const cache = new Map();

  async function read(dir) {
    try {
      const entries = await folder.listAll(blogID, dir);
      return new Map(entries.map((entry) => [key(entry.name), entry]));
    } catch (err) {
      if (err instanceof folder.NotFoundError) return null;
      throw err;
    }
  }

  return function list(dir) {
    if (!cache.has(dir)) cache.set(dir, read(dir));
    return cache.get(dir);
  };
}

// Checks one file against the folder. Resolves to { to, present } with to
// spelled as the folder already spells its directories (so /imported/2024
// joins an existing /Imported/2024 rather than making a twin), present when
// the same bytes are already there; or { conflict } with the path in the
// folder that is in the way.
async function check(list, base, file) {
  const segments = (base + "/" + file.rel).split("/").filter(Boolean);
  let dir = "/";

  for (let index = 0; index < segments.length; index++) {
    const last = index === segments.length - 1;
    const entries = await list(dir);
    const found = entries && entries.get(key(segments[index]));

    if (!found) {
      return { to: posix.join(dir, ...segments.slice(index)) };
    }

    const path = posix.join(dir, found.name);

    if (!last) {
      if (!found.isDirectory) return { conflict: path };
      dir = path;
      continue;
    }

    if (found.isDirectory) return { conflict: path };

    if (!found.sha1 || found.sha1 !== (await sha1Of(file.from)))
      return { conflict: path };

    return { to: path, present: true };
  }
}

// The groups' addresses that one of the site's posts has now. A post at a
// path this import puts a post at is this import's own, from an earlier run
// or an earlier batch (two posts of an import may share a Link:, and the
// build gives the second another address). A url key whose entry has moved
// on to another address is a redirect, which the build gives up (_setUrl.js).
async function takenLinks(blogID, groups, ownPaths) {
  const linked = groups.filter((group) => group.link);
  const taken = new Map();

  for (let start = 0; start < linked.length; start += URL_CHUNK) {
    const chunk = linked.slice(start, start + URL_CHUNK);
    const ids = await client.mGet(
      chunk.map((group) => Entry.key.url(blogID, group.link))
    );
    const found = ids.filter(Boolean);
    if (!found.length) continue;
    const entries = await Entry.get(blogID, [...new Set(found)]);
    const live = new Map(
      entries
        .filter((entry) => entry && !entry.deleted)
        .map((entry) => [entry.id, entry])
    );
    chunk.forEach((group, index) => {
      const entry = live.get(ids[index]);
      if (!entry || entry.url !== group.link) return;
      if (ownPaths.has(key(entry.path))) return;
      taken.set(group.id, entry.path);
    });
  }

  return taken;
}

// Where the import puts each of its posts, ignoring case, so that its own
// posts never count as taking an address
function ownPathsOf(base, groups) {
  return new Set(
    groups
      .filter((group) => group.text)
      .map((group) => key(base + "/" + group.text.rel))
  );
}

// Checks the groups against the folder as it is now. Resolves to
// { plan: [{ group, files: [{ from, to }], present: [to] }], conflicts,
// blocked }: per group, the files still to write and those already there
// with the same bytes, and what is in the way. Two files of the import
// whose paths differ only in case or Unicode form would land on one file,
// so the second is in the way of the first. A group in the way of something
// is no longer the import's own (ownPaths loses its post, for every later
// survey too): the post at its path stays the site's, with its address.
async function survey(blogID, base, groups, ownPaths) {
  const list = listings(blogID);
  const plan = [];
  const conflicts = { files: [], addresses: [] };
  const blocked = new Set();
  const reserved = new Map();

  for (const group of groups) {
    const files = [];
    const present = [];
    for (const file of group.files) {
      const result = await check(list, base, file);
      const taken = result.to && reserved.get(key(result.to));
      if (result.conflict || (taken && taken.group !== group.id)) {
        conflicts.files.push({
          group: group.id,
          path: result.conflict || taken.path,
        });
        blocked.add(group.id);
        continue;
      }
      reserved.set(key(result.to), { group: group.id, path: result.to });
      if (result.present) present.push(result.to);
      else files.push({ from: file.from, to: result.to });
    }
    plan.push({ group, files, present });
  }

  for (const group of groups)
    if (blocked.has(group.id) && group.text)
      ownPaths.delete(key(base + "/" + group.text.rel));

  // A post whose file is already listed as in the way holds its address
  // because it is that file: listing the address too names it twice
  const inTheWay = new Set(conflicts.files.map((file) => key(file.path)));

  for (const [id, path] of await takenLinks(blogID, groups, ownPaths)) {
    blocked.add(id);
    if (inTheWay.has(key(path))) continue;
    const group = groups.find((candidate) => candidate.id === id);
    conflicts.addresses.push({ group: id, address: group.link, path });
  }

  return { plan, conflicts, blocked };
}

// The commit message for a client that records one (Git): "Import from
// Ghost (my-export.zip)", "Import from a feed (example.com)". The source is
// the import ID's label (init.js), the part in brackets what the import list
// shows for it.
async function messageFor(importDirectory, importID) {
  const id = String(importID || "");
  const label = id.slice(0, id.lastIndexOf("-"));
  const source = label === "Feed" ? "a feed" : label;
  let identifier = "";
  try {
    identifier = await fs.readFile(
      join(importDirectory, "identifier.txt"),
      "utf8"
    );
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  // One line: the store refuses a message with a newline or a NUL
  identifier = identifier
    .split("\0")
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  const message = source ? "Import from " + source : "Import";
  return identifier ? message + " (" + identifier + ")" : message;
}

async function readState(importDirectory) {
  try {
    return await fs.readJson(join(importDirectory, STATE_FILE));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

async function writeState(importDirectory, state) {
  const temporary = join(importDirectory, STATE_FILE + ".part");
  await fs.outputJson(temporary, state);
  await fs.move(temporary, join(importDirectory, STATE_FILE), {
    overwrite: true,
  });
}

async function readJsonOrNull(path) {
  try {
    return await fs.readJson(path);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

function readConflicts(importDirectory) {
  return readJsonOrNull(join(importDirectory, CONFLICTS_FILE));
}

// { files: [{ group, path }], addresses: [{ group, address, path }] }, as
// conflicts.json: what the last run that skipped conflicts left out
function readSkipped(importDirectory) {
  return readJsonOrNull(join(importDirectory, SKIPPED_FILE));
}

// As the import's own status (init.js): in status.txt for the list, and
// published for the page's live updates
async function publish(importDirectory, blogID, importID, message) {
  try {
    await fs.outputFile(join(importDirectory, "status.txt"), message);
    await client.publish(
      "import:status:" + blogID,
      JSON.stringify({ status: message, importID })
    );
  } catch (err) {
    console.error("Failed to publish import status", err);
  }
}

// Stops with nothing more written, for the person to decide on the
// conflicts page
async function waiting(importDirectory, state, conflicts, status) {
  await fs.outputJson(join(importDirectory, CONFLICTS_FILE), conflicts);
  Object.assign(state, {
    state: "waiting",
    conflicts: {
      files: conflicts ? conflicts.files.length : 0,
      addresses: conflicts ? conflicts.addresses.length : 0,
    },
  });
  await writeState(importDirectory, state);
  await status("Waiting for you");
  return state;
}

function lockBusy(err) {
  return !!err && /Failed to acquire folder lock/.test(err.message);
}

async function withRetries(state, fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!lockBusy(err) || attempt >= LOCK_RETRIES) throw err;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(60000, 2000 * 2 ** attempt))
      );
      state.check();
    }
  }
}

// Whether a placement can start now: the import finished and was not
// cancelled or deleted, and nothing holds its lease
async function startable(importDirectory) {
  const exists = (name) => fs.pathExists(join(importDirectory, name));

  if ((await exists("deleted.txt")) || (await exists("cancelled.txt")))
    return "This import was cancelled";
  if (!(await exists("result.zip")) || !(await exists("output")))
    return "This import hasn't finished";
  const expiresAt = lifecycle.leaseExpiry(importDirectory);
  if (expiresAt !== undefined && expiresAt > Date.now())
    return "This import is still running";
  return null;
}

// Adds the import's files to the folder destination.path of the blog. mode
// is "ask" (stop at any conflict) or "skip" (leave out what conflicts).
// Resolves to the state it wrote to placement.json. Throws a PlaceError
// (code ENOTREADY) without writing anything when it can't start.
async function place({ blog, importDirectory, importID, destination, mode }) {
  mode = mode === "skip" ? "skip" : "ask";
  destination = destination || (await destinations.read(importDirectory));

  if (!destination || destination.type !== "folder")
    throw new PlaceError("This import has no folder to go to", "ENOTREADY");

  const refused = destinations.refusal(destination.path);
  if (refused) throw new PlaceError(refused, "ENOTREADY");

  const reason = await startable(importDirectory);
  if (reason) throw new PlaceError(reason, "ENOTREADY");

  // A cancel sent before this run started is honoured: whoever starts a
  // new run on purpose (the conflicts page, Add to my folder) clears it first
  await destinations.save(importDirectory, destination);

  // An earlier run of this function (it writes added) may have written a
  // file to the site's folder and then failed to send it on to the client's
  // storage (iCloud saves locally first), so a retry writes again the files
  // whose bytes are already there rather than trusting them
  const previous = await readState(importDirectory);
  const retry = !!(previous && "added" in previous);

  const lease = lifecycle.create(importDirectory, { marker: MARKER });
  const base = destination.path === "/" ? "" : destination.path;
  const state = {
    path: destination.path,
    // Kept so that trying a failed or interrupted run again skips as it did
    mode,
    state: "running",
    total: 0,
    added: 0,
    skipped: 0,
    ignored: 0,
    conflicts: null,
    error: null,
  };

  const status = (message) =>
    publish(importDirectory, blog.id, importID, message);

  try {
    await writeState(importDirectory, state);
    // What an earlier run skipped is no longer this run's
    await fs.remove(join(importDirectory, SKIPPED_FILE));
    await status("Adding to " + destination.path);
    lease.check();

    const { groups, ignored } = await manifest(join(importDirectory, "output"));
    const ownPaths = ownPathsOf(base, groups);
    state.ignored = ignored;
    lease.check();

    const surveyed = await survey(blog.id, base, groups, ownPaths);
    lease.check();

    if (mode === "ask" && surveyed.blocked.size) {
      return await waiting(importDirectory, state, surveyed.conflicts, status);
    }

    const plan = surveyed.plan.filter(
      (item) => !surveyed.blocked.has(item.group.id)
    );
    const skipped = {
      files: [...surveyed.conflicts.files],
      addresses: [...surveyed.conflicts.addresses],
    };
    const size = (item) => item.files.length + item.present.length;
    state.skipped = surveyed.blocked.size;
    state.total = plan.reduce((sum, item) => sum + size(item), 0);

    // Groups are kept whole within a batch, so a post and its images go in
    // the same sync and are checked again together. Files already there are
    // queued again too: a run stopped between writing a file and queueing it
    // would otherwise leave it unbuilt.
    const batches = [];
    const atOnce = !!(blogFolder.writesAtOnce && blogFolder.writesAtOnce(blog));
    let batch = [];
    let count = 0;
    let bytes = 0;
    for (const item of plan) {
      if (!size(item)) continue;
      let itemBytes = 0;
      if (atOnce)
        for (const file of item.files)
          itemBytes += (await fs.stat(file.from)).size;
      const full = atOnce
        ? bytes + itemBytes > ONCE_BYTES
        : count + size(item) > BATCH;
      if (batch.length && full) {
        batches.push(batch);
        batch = [];
        count = 0;
        bytes = 0;
      }
      batch.push(item);
      count += size(item);
      bytes += itemBytes;
    }
    if (batch.length) batches.push(batch);

    for (const items of batches) {
      lease.check();
      await withRetries(lease, () =>
        sync(blog.id, async function (syncFolder) {
          // Every sync settles the pill's total when it ends, so each one
          // says what is left
          await syncFolder.expect(state.total - state.added);

          // Again inside the lock, which every sync holds while it changes
          // the folder: a file synced since the survey is a conflict
          const again = await survey(
            blog.id,
            base,
            items.map((item) => item.group),
            ownPaths
          );

          if (again.blocked.size && mode === "ask") {
            await fs.outputJson(
              join(importDirectory, CONFLICTS_FILE),
              again.conflicts
            );
            throw new PlaceError("Files appeared", "ECONFLICT");
          }

          const kept = again.plan.filter(
            (item) => !again.blocked.has(item.group.id)
          );
          const files = kept.flatMap((item) => item.files);
          const present = kept.flatMap((item) => item.present);
          if (retry)
            for (const item of kept)
              for (const to of item.present) {
                const file = item.group.files.find(
                  (candidate) => key(base + "/" + candidate.rel) === key(to)
                );
                if (file) files.push({ from: file.from, to });
              }
          if (retry) present.length = 0;
          state.skipped += again.blocked.size;
          skipped.files.push(...again.conflicts.files);
          skipped.addresses.push(...again.conflicts.addresses);
          state.total -= again.plan
            .filter((item) => again.blocked.has(item.group.id))
            .reduce((sum, item) => sum + size(item), 0);

          for (const path of present) {
            await syncFolder.queue(path);
            state.added++;
          }

          if (atOnce) {
            lease.check();
            await blogFolder.writeMany(
              blog,
              files.map((file) => ({ path: file.to, sourcePath: file.from })),
              { message: await messageFor(importDirectory, importID) }
            );
            for (const file of files) {
              await syncFolder.queue(file.to);
              state.added++;
            }
          } else {
            for (const file of files) {
              lease.check();
              await blogFolder.writeFrom(blog, file.to, file.from);
              await syncFolder.queue(file.to);
              state.added++;
            }
          }
        })
      );
      await writeState(importDirectory, state);
    }

    await fs.outputJson(join(importDirectory, SKIPPED_FILE), skipped);
    state.state = "done";
    await writeState(importDirectory, state);
    await status("Added to " + destination.path);
    return state;
  } catch (err) {
    // A replaced owner must not write over another run's state
    if (!lease.ownsLease()) throw err;

    if (err.code === "ECONFLICT") {
      const conflicts = await readConflicts(importDirectory);
      return await waiting(importDirectory, state, conflicts, status);
    }

    const cancelled = await fs.pathExists(join(importDirectory, MARKER));
    if (!cancelled) console.error("Import: adding to the folder failed", err);
    Object.assign(state, {
      state: cancelled ? "cancelled" : "failed",
      error: cancelled ? null : String(err.message || err),
    });
    await writeState(importDirectory, state);
    await status(
      cancelled
        ? "Stopped adding to " + destination.path
        : "Couldn't add to " + destination.path
    );
    return state;
  } finally {
    lease.dispose();
    if (lease.ownsLease())
      await fs.remove(join(importDirectory, "running.txt"));
  }
}

async function cancel(importDirectory) {
  await lifecycle.cancel(importDirectory, { marker: MARKER });
}

// The person chose not to add the files after all (the conflicts page)
async function decline(importDirectory) {
  const expiresAt = lifecycle.leaseExpiry(importDirectory);
  if (expiresAt !== undefined && expiresAt > Date.now())
    throw new PlaceError("This import is still being added", "EBUSY");
  const state = (await readState(importDirectory)) || {};
  await writeState(importDirectory, { ...state, state: "declined" });
}

// Before a run the person asked for: forgets an earlier cancel
async function clearCancel(importDirectory) {
  await fs.remove(join(importDirectory, MARKER));
}

module.exports = {
  place,
  cancel,
  clearCancel,
  decline,
  startable,
  readState,
  readConflicts,
  readSkipped,
  manifest,
  survey,
  PlaceError,
  MARKER,
};
