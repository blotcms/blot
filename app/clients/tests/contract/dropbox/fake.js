// An in-memory Dropbox for the sync client contract (../index.js). It keeps
// the files of one app folder and a log of every change made to them, and
// hands out a client which answers the few Dropbox API calls the sync, the
// hourly walk and disconnect make, the way the dropbox SDK does:
// { result } on success, an error with status (and a Dropbox error body for a
// 409) on failure. Nothing goes over the network.
//
// The changes it reports follow Dropbox's own list_folder rules, as far as
// the client relies on them:
// - a cursor is a position in the change log; continuing from it returns
//   each path changed since, once, in the order of its latest change
// - a removed folder is reported as one deleted entry, not one per file
// - a move is a deleted entry for the old path and entries for the new one
// - a rename that only changes case reports the new path and nothing for the
//   old one, which is why delta.js has to work out the delete itself
const crypto = require("crypto");
const { posix } = require("path");

const BLOCK_SIZE = 4 * 1024 * 1024;

// Dropbox's content_hash: the SHA-256 of the SHA-256s of each 4 MB block
function contentHash(buffer) {
  const overall = crypto.createHash("sha256");
  for (let offset = 0; offset < buffer.length; offset += BLOCK_SIZE) {
    overall.update(
      crypto
        .createHash("sha256")
        .update(buffer.subarray(offset, offset + BLOCK_SIZE))
        .digest()
    );
  }
  return overall.digest("hex");
}

// "/Posts/a.md" for "Posts/a.md", "/Posts/" or "/Posts//a.md"
function normalize(path) {
  return posix.resolve("/", path);
}

function dropboxError(status, summary) {
  const err = new Error("Dropbox fake: " + summary);
  err.status = status;
  if (status === 409) {
    const [tag, inner] = summary.split("/");
    err.error = {
      error_summary: summary,
      error: { ".tag": tag, [tag]: { ".tag": inner } },
    };
  }
  return err;
}

class FakeDropbox {
  constructor() {
    // path_lower => { folder, path_display, contents, modified }
    this.items = new Map();
    this.log = [];
    this.failing = new Set();
    this.holds = new Map();
    // How many times a client has asked for the changes since a cursor
    this.listings = 0;
    this.revoked = false;
    this.account_id = "dbid:contract-" + crypto.randomBytes(6).toString("hex");
  }

  // The cursor for the folder as it is now
  latestCursor() {
    return "fake-cursor:" + this.log.length;
  }

  metadata(pathLower) {
    const item = this.items.get(pathLower);
    const path_display = item.path_display;
    const base = {
      name: posix.basename(path_display),
      path_display,
      path_lower: pathLower,
      id: "id:" + pathLower,
    };

    if (item.folder) return Object.assign({ ".tag": "folder" }, base);

    return Object.assign({ ".tag": "file" }, base, {
      size: item.contents.length,
      content_hash: contentHash(item.contents),
      rev: crypto.createHash("sha1").update(item.contents).digest("hex"),
      server_modified: new Date(item.modified).toISOString(),
      client_modified: new Date(item.modified).toISOString(),
    });
  }

  // A deleted entry's path_display is only promised to have the last part
  // in the right case, so the parents are given in lower case, as the
  // client must cope with
  record(pathLower, deletedDisplay) {
    if (this.items.has(pathLower)) {
      this.log.push(this.metadata(pathLower));
      return;
    }
    const name = posix.basename(deletedDisplay || pathLower);
    const path_display = posix.join(posix.dirname(pathLower), name);
    this.log.push({
      ".tag": "deleted",
      name,
      path_display,
      path_lower: pathLower,
    });
  }

  // The paths of everything inside a folder, parents before children
  descendants(pathLower) {
    return [...this.items.keys()]
      .filter((p) => p.startsWith(pathLower + "/"))
      .sort();
  }

  async mkdir(path) {
    path = normalize(path);
    if (path === "/") return;
    await this.mkdir(posix.dirname(path));
    const lower = path.toLowerCase();
    if (this.items.has(lower)) return;
    this.items.set(lower, { folder: true, path_display: path });
    this.record(lower);
  }

  async write(path, contents) {
    path = normalize(path);
    await this.mkdir(posix.dirname(path));
    const lower = path.toLowerCase();
    const existing = this.items.get(lower);
    this.items.set(lower, {
      folder: false,
      // Dropbox keeps the case a file was first given
      path_display: existing ? existing.path_display : path,
      contents: Buffer.from(contents),
      modified: Date.now(),
    });
    this.record(lower);
  }

  async remove(path) {
    const lower = normalize(path).toLowerCase();
    if (!this.items.has(lower)) throw new Error("No such item: " + path);
    const { path_display } = this.items.get(lower);
    for (const p of this.descendants(lower)) this.items.delete(p);
    this.items.delete(lower);
    this.record(lower, path_display);
  }

  async move(from, to) {
    from = normalize(from);
    to = normalize(to);
    const fromLower = from.toLowerCase();
    const toLower = to.toLowerCase();
    if (!this.items.has(fromLower)) throw new Error("No such item: " + from);

    const moved = [fromLower, ...this.descendants(fromLower)].map((p) => [
      p,
      this.items.get(p),
    ]);

    for (const [p] of moved) this.items.delete(p);
    if (fromLower !== toLower) {
      await this.mkdir(posix.dirname(to));
      this.record(fromLower, moved[0][1].path_display);
    }

    for (const [p, item] of moved) {
      const display = to + item.path_display.slice(from.length);
      const lower = toLower + p.slice(fromLower.length);
      this.items.set(lower, Object.assign({}, item, { path_display: display }));
      this.record(lower);
    }
  }

  fail(path) {
    this.failing.add(normalize(path).toLowerCase());
  }

  heal(path) {
    this.failing.delete(normalize(path).toLowerCase());
  }

  hold(path) {
    let reached;
    let release;
    const hold = {
      reached: new Promise((resolve) => (reached = resolve)),
      released: new Promise((resolve) => (release = resolve)),
    };
    hold.reach = reached;
    hold.release = release;
    this.holds.set(normalize(path).toLowerCase(), hold);
    return { reached: hold.reached, release };
  }

  // The changes logged since position, each path once, in the order of its
  // latest change
  changesSince(position) {
    const latest = new Map();
    for (const entry of this.log.slice(position)) {
      latest.delete(entry.path_lower);
      latest.set(entry.path_lower, entry);
    }
    return [...latest.values()];
  }

  // A client like the dropbox SDK's. signal is the one loadClient is given
  // (the sync's folder.signal): once it aborts, every call rejects with its
  // reason, as the SDK's fetch does.
  client(signal) {
    const remote = this;

    function check() {
      if (signal && signal.aborted) throw signal.reason;
      if (remote.revoked) throw dropboxError(401, "invalid_access_token/");
    }

    function position(cursor) {
      const match = /^fake-cursor:(\d+)$/.exec(cursor || "");
      if (!match) throw dropboxError(409, "reset/");
      return Number(match[1]);
    }

    function list(path, recursive) {
      const root = path ? normalize(path).toLowerCase() : "/";
      if (root !== "/" && !remote.items.has(root))
        throw dropboxError(409, "path/not_found");
      return [...remote.items.keys()]
        .filter((p) => {
          if (root !== "/" && !p.startsWith(root + "/")) return false;
          if (root === "/" && p === "/") return false;
          return recursive || posix.dirname(p) === root;
        })
        .sort()
        .map((p) => remote.metadata(p));
    }

    return {
      async filesListFolder({ path, recursive }) {
        check();
        return {
          result: {
            entries: list(path, recursive),
            cursor: remote.latestCursor(),
            has_more: false,
          },
        };
      },

      async filesListFolderContinue({ cursor }) {
        check();
        remote.listings++;
        return {
          result: {
            entries: remote.changesSince(position(cursor)),
            cursor: remote.latestCursor(),
            has_more: false,
          },
        };
      },

      async filesListFolderGetLatestCursor() {
        check();
        return { result: { cursor: remote.latestCursor() } };
      },

      async filesGetMetadata({ path }) {
        check();
        const lower = normalize(path).toLowerCase();
        if (!remote.items.has(lower)) throw dropboxError(409, "path/not_found");
        return { result: remote.metadata(lower) };
      },

      async filesDownload({ path }) {
        check();
        const lower = normalize(path).toLowerCase();
        const hold = remote.holds.get(lower);

        if (hold) {
          remote.holds.delete(lower);
          hold.reach();
          await hold.released;
          check();
        }

        if (remote.failing.has(lower))
          throw dropboxError(503, "internal_server_error/");

        const item = remote.items.get(lower);
        if (!item || item.folder) throw dropboxError(409, "path/not_found");

        return {
          result: Object.assign(remote.metadata(lower), {
            fileBinary: Buffer.from(item.contents),
          }),
        };
      },

      // Only asked to date a removal the hourly walk can't otherwise explain:
      // "don't know" is an answer it handles
      async filesListRevisions() {
        check();
        throw dropboxError(409, "path/not_found");
      },

      async authTokenRevoke() {
        check();
        remote.revoked = true;
        return { result: null };
      },
    };
  }
}

module.exports = FakeDropbox;
