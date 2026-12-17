// An in-memory Dropbox for the sync client contract (../index.js). It keeps
// the files of one account and a log of every change made to them, and hands
// out a client which answers the Dropbox API calls the setup transfer, the
// sync, the hourly walk and disconnect make, the way the dropbox SDK does:
// { result } on success, an error with status (and a Dropbox error body for a
// 409) on failure. Nothing goes over the network. Paths here are the
// account's, not the blog's: the adapter puts the blog in a folder of its own.
//
// It follows Dropbox's own rules where the client relies on them:
// - every file and folder has an ID, kept when it is moved or renamed
// - a cursor is a position in the change log; continuing from it returns
//   each path changed since, once, in the order of its latest change
// - answers come in pages of pageSize entries, with has_more, and a cursor
//   for the next page
// - a cursor can expire (expireCursor): continuing from it fails with a 409
//   "reset", and the client must list the folder again
// - a full listing with include_deleted lists what used to be there too
// - a removed folder is reported as one deleted entry, not one per file
// - a move is a deleted entry for the old path and entries for the new one
// - a rename that only changes case reports the new path and nothing for the
//   old one, which is why delta.js has to work out the delete itself
// - a deleted entry's path_display is only promised to have its last part in
//   the right case, so the parents are given in lower case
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
    // path_lower => { id, folder, path_display, contents, modified }
    this.items = new Map();
    this.log = [];
    this.failing = new Set();
    this.holds = new Map();
    this.pages = new Map();
    this.pageSize = Infinity;
    this.epoch = 0;
    this.nextID = 1;
    this.revoked = false;
    this.account_id = "dbid:contract-" + crypto.randomBytes(6).toString("hex");
  }

  // The cursor for the account as it is now
  latestCursor() {
    return "fake-cursor:" + this.epoch + ":" + this.log.length;
  }

  // Cursors handed out so far stop working
  expireCursor() {
    this.epoch++;
  }

  idOf(path) {
    const item = this.items.get(normalize(path).toLowerCase());
    return item && item.id;
  }

  // The path_lower a path or "id:..." names, or undefined
  lookup(path) {
    if (!path) return "/";
    if (path.startsWith("id:")) {
      for (const [lower, item] of this.items)
        if (item.id === path) return lower;
      return undefined;
    }
    const lower = normalize(path).toLowerCase();
    return lower === "/" || this.items.has(lower) ? lower : undefined;
  }

  metadata(pathLower) {
    const item = this.items.get(pathLower);
    const path_display = item.path_display;
    const base = {
      name: posix.basename(path_display),
      path_display,
      path_lower: pathLower,
      id: item.id,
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

  deletedEntry(pathLower, display) {
    const name = posix.basename(display || pathLower);
    return {
      ".tag": "deleted",
      name,
      path_display: posix.join(posix.dirname(pathLower), name),
      path_lower: pathLower,
    };
  }

  record(pathLower, deletedDisplay) {
    this.log.push(
      this.items.has(pathLower)
        ? this.metadata(pathLower)
        : this.deletedEntry(pathLower, deletedDisplay)
    );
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
    this.items.set(lower, {
      id: "id:" + this.nextID++,
      folder: true,
      path_display: path,
    });
    this.record(lower);
  }

  async write(path, contents) {
    path = normalize(path);
    await this.mkdir(posix.dirname(path));
    const lower = path.toLowerCase();
    const existing = this.items.get(lower);
    this.items.set(lower, {
      id: existing ? existing.id : "id:" + this.nextID++,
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
    const fromDisplay = moved[0][1].path_display;

    for (const [p] of moved) this.items.delete(p);
    if (fromLower !== toLower) {
      await this.mkdir(posix.dirname(to));
      this.record(fromLower, fromDisplay);
    }

    for (const [p, item] of moved) {
      const display = to + item.path_display.slice(fromDisplay.length);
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
    let reach;
    let release;
    const reached = new Promise((resolve) => (reach = resolve));
    const released = new Promise((resolve) => (release = resolve));
    this.holds.set(normalize(path).toLowerCase(), { reach, released });
    return { reached, release };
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

  // Everything under root, and with deleted, what used to be: the paths
  // whose latest change was a removal
  listing(root, recursive, deleted) {
    const inside = (p) =>
      p !== root &&
      (root === "/" || p.startsWith(root + "/")) &&
      (recursive || posix.dirname(p) === root);

    const entries = [...this.items.keys()]
      .filter(inside)
      .sort()
      .map((p) => this.metadata(p));

    if (deleted)
      for (const entry of this.changesSince(0))
        if (entry[".tag"] === "deleted" && inside(entry.path_lower))
          entries.push(entry);

    return entries;
  }

  // The first page of entries, with a cursor for the next page or, on the
  // last, for the changes after the log's position end
  page(entries, end, offset = 0, id = null) {
    const slice = entries.slice(offset, offset + this.pageSize);
    const next = offset + slice.length;

    if (next >= entries.length)
      return {
        entries: slice,
        cursor: "fake-cursor:" + this.epoch + ":" + end,
        has_more: false,
      };

    if (!id) {
      id = "p" + this.pages.size;
      this.pages.set(id, { entries, end, epoch: this.epoch });
    }

    return {
      entries: slice,
      cursor: "fake-page:" + id + ":" + next,
      has_more: true,
    };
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

    function existing(path) {
      const lower = remote.lookup(path);
      if (lower === undefined) throw dropboxError(409, "path/not_found");
      return lower;
    }

    return {
      async filesListFolder({ path, recursive, include_deleted }) {
        check();
        const entries = remote.listing(
          existing(path),
          recursive,
          include_deleted
        );
        return { result: remote.page(entries, remote.log.length) };
      },

      async filesListFolderContinue({ cursor }) {
        check();
        let match = /^fake-page:(\w+):(\d+)$/.exec(cursor || "");
        if (match) {
          const page = remote.pages.get(match[1]);
          if (!page || page.epoch !== remote.epoch)
            throw dropboxError(409, "reset/");
          return {
            result: remote.page(
              page.entries,
              page.end,
              Number(match[2]),
              match[1]
            ),
          };
        }

        match = /^fake-cursor:(\d+):(\d+)$/.exec(cursor || "");
        if (!match || Number(match[1]) !== remote.epoch)
          throw dropboxError(409, "reset/");
        const position = Number(match[2]);
        return {
          result: remote.page(remote.changesSince(position), remote.log.length),
        };
      },

      async filesListFolderGetLatestCursor() {
        check();
        return { result: { cursor: remote.latestCursor() } };
      },

      async filesGetMetadata({ path }) {
        check();
        return { result: remote.metadata(existing(path)) };
      },

      async filesCreateFolder({ path }) {
        check();
        await remote.mkdir(path);
        return { result: remote.metadata(existing(path)) };
      },

      async filesDelete({ path }) {
        check();
        const lower = existing(path);
        const metadata = remote.metadata(lower);
        await remote.remove(lower);
        return { result: metadata };
      },

      async filesDownload({ path }) {
        check();
        const lower = remote.lookup(path);
        const hold = lower && remote.holds.get(lower);

        if (hold) {
          remote.holds.delete(lower);
          hold.reach();
          await hold.released;
          check();
        }

        if (lower && remote.failing.has(lower))
          throw dropboxError(503, "internal_server_error/");

        const item = lower && remote.items.get(lower);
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

      // Plenty of room, for the setup transfer's check
      async usersGetSpaceUsage() {
        check();
        return {
          result: {
            used: 0,
            allocation: { ".tag": "individual", allocated: 2 ** 40 },
          },
        };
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
