// An in-memory Google Drive for the sync client contract (../index.js). It
// keeps one person's My Drive, the folders they share with a service account,
// and a log of every change the service account can see, and hands out a
// client which answers the Drive v3 calls the Google Drive client makes, the
// way @googleapis/drive does: { data } on success, an error carrying the
// HTTP status and Drive's reasons (code, response.status, errors) on failure.
// Nothing goes over the network. Paths here are the owner's, from the root
// of their My Drive: the adapter puts the blog in a folder of its own.
//
// It follows Drive's own rules where the client relies on them, and gives the
// least kind answer its documentation allows:
// - items are found by ID, not path. An item's ID never changes, a rename or
//   move only changes its name or parents, and names are case sensitive
// - the service account sees only what is shared with it: a shared folder and
//   everything inside it. The shared folder itself is listed without parents,
//   since the owner's My Drive is not the service account's to see
// - changes.list answers from a page token: each item changed since, once, in
//   its state now, in the order of its latest change, a page at a time, with
//   newStartPageToken on the last page. A change is recorded for the item
//   changed alone: nothing for its parent folder, and nothing for the items
//   inside a folder that is moved, renamed or trashed
// - a file or folder removed goes to the trash, as the web page and Drive
//   for desktop do: changes.list reports it with trashed: true, not as
//   removed. A folder in the trash takes everything inside it out of
//   listings (trashed = false) without a change of their own. An item the
//   service account can no longer see (deleted for good, or no longer
//   shared) is reported as removed, with no file
// - a move or rename leaves modifiedTime alone
// - Drive documents that page tokens don't expire, but it refuses one it
//   won't take with 400 "Invalid Value", reason invalid, location pageToken.
//   refuseCursor() simulates that: the tokens handed out so far are refused,
//   and the client must start again from a new one
// - a listing's order is not promised, so it comes newest first
// - only the fields asked for are returned (fields), and Drive's own few
//   when none are (about.get, which has none, refuses a request without)
// - files.get with alt=media gives a stream only when responseType "stream"
//   is asked for
// - a push channel (changes.watch) is kept until channels.stop; push() lists
//   the channels Drive would notify
// - Google Docs, Sheets and the rest are not modelled: the contract writes
//   plain files only, so export fails
const crypto = require("crypto");
const { posix } = require("path");
const { Readable } = require("stream");

const FOLDER = "application/vnd.google-apps.folder";
const ROOT = "root";

// Drive's default page size for files.list, and the most changes.list gives
const LIST_PAGE_SIZE = 100;
const CHANGES_PAGE_SIZE = 100;

// Drive's errors, as googleapis raises them
function driveError(status, reason, message) {
  const errors = [{ domain: "global", reason, message }];
  const err = new Error(message);
  err.code = status;
  err.status = status;
  err.errors = errors;
  err.response = {
    status,
    data: { error: { code: status, message, errors } },
  };
  return err;
}

// Drive's answer to a page token it won't take
const invalidPageToken = () => {
  const err = driveError(400, "invalid", "Invalid Value");
  // The same list is in err.response.data.error.errors
  Object.assign(err.errors[0], {
    locationType: "parameter",
    location: "pageToken",
  });
  return err;
};

const notFound = (id) => driveError(404, "notFound", "File not found: " + id);

// "nextPageToken, files/id, files(name,parents), changes(file(name))" as a
// tree of the fields to keep: { nextPageToken: true, files: { id: true, ...
// } }, true keeping a field whole
// Field names that would reach an object's prototype are dropped, and the
// trees have none
const UNSAFE = new Set(["__proto__", "constructor", "prototype"]);

function parseFields(spec) {
  let i = 0;
  const merge = (a, b) => {
    if (a === true || b === true) return true;
    if (!a) return b;
    for (const key of Object.keys(b))
      if (!UNSAFE.has(key)) a[key] = merge(a[key], b[key]);
    return a;
  };
  const list = () => {
    const tree = Object.create(null);
    for (;;) {
      let name = "";
      while (i < spec.length && !",()".includes(spec[i])) name += spec[i++];
      let sub = true;
      if (spec[i] === "(") {
        i++;
        sub = list();
        i++;
      }
      const parts = name.trim().split("/").filter(Boolean);
      if (parts.length && !parts.some((part) => UNSAFE.has(part))) {
        let branch = sub;
        for (const part of parts.slice(1).reverse())
          branch = Object.assign(Object.create(null), { [part]: branch });
        tree[parts[0]] = merge(tree[parts[0]], branch);
      }
      if (spec[i] !== ",") return tree;
      i++;
    }
  };
  return spec.trim() === "*" ? true : list();
}

function project(value, tree) {
  if (tree === true || value === null || typeof value !== "object")
    return value;
  if (Array.isArray(value)) return value.map((each) => project(each, tree));
  const kept = {};
  for (const key of Object.keys(tree))
    if (value[key] !== undefined) kept[key] = project(value[key], tree[key]);
  return kept;
}

// The fields Drive gives when a request names none
const DEFAULT_FILE = { kind: true, id: true, name: true, mimeType: true };
const DEFAULTS = {
  get: DEFAULT_FILE,
  permissions: {
    kind: true,
    nextPageToken: true,
    permissions: { kind: true, id: true, type: true, role: true },
  },
  list: {
    kind: true,
    nextPageToken: true,
    incompleteSearch: true,
    files: DEFAULT_FILE,
  },
  changes: {
    kind: true,
    nextPageToken: true,
    newStartPageToken: true,
    changes: {
      kind: true,
      changeType: true,
      time: true,
      removed: true,
      fileId: true,
      file: DEFAULT_FILE,
    },
  },
};

const answer = (data, fields, defaults) => ({
  data: project(data, fields ? parseFields(fields) : defaults),
});

async function readBody(body) {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (typeof body === "string" || Buffer.isBuffer(body))
    return Buffer.from(body);
  const chunks = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

class FakeDrive {
  constructor({ ownerEmail, serviceAccountEmail }) {
    this.ownerEmail = ownerEmail;
    this.serviceAccountEmail = serviceAccountEmail;
    this.ownerPermissionId =
      "perm-owner-" + crypto.randomBytes(4).toString("hex");
    this.serviceAccountPermissionId =
      "perm-sa-" + crypto.randomBytes(4).toString("hex");

    // id => { id, name, mimeType, parent, trashed, contents, modifiedTime,
    // createdTime, version }
    this.items = new Map();
    // Folder id => when it was shared with the service account
    this.shares = new Map();
    // Every change the service account could see: { fileId, time }
    this.log = [];
    this.epoch = 0;
    this.pages = new Map();
    this.channels = new Map();
    this.failing = new Set();
    this.holds = new Map();
    this.pageSize = Infinity;
    this.lastTime = 0;
  }

  // Drive's clock, which never gives the same time twice
  now() {
    this.lastTime = Math.max(Date.now(), this.lastTime + 1);
    return this.lastTime;
  }

  newID() {
    // Drive's IDs are 33 characters, with no order to them
    return "1" + crypto.randomBytes(24).toString("base64url").slice(0, 32);
  }

  // Whether an item is in, or is, a folder shared with the service account
  visible(id) {
    for (let at = id; at && at !== ROOT; at = this.items.get(at)?.parent)
      if (this.shares.has(at) && this.items.has(at)) return true;
    return false;
  }

  // Trashed itself, or inside a folder in the trash
  trashed(id) {
    for (let at = id; at && at !== ROOT; at = this.items.get(at)?.parent)
      if (this.items.get(at)?.trashed) return true;
    return false;
  }

  children(parentId) {
    return [...this.items.values()].filter(
      (item) => item.parent === parentId && !this.trashed(item.id)
    );
  }

  // The ID of the item at path, or undefined. Where Drive has two items of
  // the same name, the older.
  idOf(path) {
    let id = ROOT;
    for (const name of posix.resolve("/", path).split("/").filter(Boolean)) {
      const child = this.children(id)
        .filter((item) => item.name === name)
        .sort((a, b) => a.createdTime - b.createdTime)[0];
      if (!child) return undefined;
      id = child.id;
    }
    return id;
  }

  existing(path) {
    const id = this.idOf(path);
    if (!id || id === ROOT) throw new Error("Drive fake: no item at " + path);
    return id;
  }

  // Records a change the service account could see before it or can now
  record(id, wasVisible) {
    if (wasVisible || this.visible(id))
      this.log.push({ fileId: id, time: new Date(this.now()).toISOString() });
  }

  create(parent, name, fields) {
    const id = this.newID();
    const at = this.now();
    this.items.set(
      id,
      Object.assign(
        {
          id,
          name,
          parent,
          trashed: false,
          createdTime: at,
          modifiedTime: at,
          version: 1,
        },
        fields
      )
    );
    this.record(id, false);
    return id;
  }

  async mkdir(path) {
    let id = ROOT;
    for (const name of posix.resolve("/", path).split("/").filter(Boolean)) {
      const folder = this.children(id).find(
        (item) => item.name === name && item.mimeType === FOLDER
      );
      id = folder ? folder.id : this.create(id, name, { mimeType: FOLDER });
    }
    return id;
  }

  setContents(id, contents) {
    const item = this.items.get(id);
    item.contents = Buffer.from(contents);
    item.modifiedTime = this.now();
    item.version++;
    this.record(id, this.visible(id));
  }

  async write(path, contents) {
    path = posix.resolve("/", path);
    const parent = await this.mkdir(posix.dirname(path));
    const name = posix.basename(path);
    const existing = this.children(parent).find(
      (item) => item.name === name && item.mimeType !== FOLDER
    );
    if (existing) return this.setContents(existing.id, contents);
    this.create(parent, name, {
      mimeType: "text/plain",
      contents: Buffer.from(contents),
    });
  }

  // Moves a file or folder to the trash, a folder with everything in it
  async remove(path) {
    const id = this.existing(path);
    this.items.get(id).trashed = true;
    this.record(id, true);
  }

  async move(from, to) {
    const id = this.existing(from);
    const wasVisible = this.visible(id);
    to = posix.resolve("/", to);
    const parent = await this.mkdir(posix.dirname(to));
    const item = this.items.get(id);
    item.name = posix.basename(to);
    item.parent = parent;
    this.record(id, wasVisible);
  }

  // The owner shares a folder with the service account as an editor
  share(path) {
    const id = this.existing(path);
    if (this.shares.has(id)) return id;
    this.shares.set(id, this.now());
    this.record(id, false);
    return id;
  }

  fail(path) {
    this.failing.add(this.existing(path));
  }

  heal(path) {
    this.failing.delete(this.existing(path));
  }

  hold(path) {
    let reach;
    let release;
    const reached = new Promise((resolve) => (reach = resolve));
    const released = new Promise((resolve) => (release = resolve));
    this.holds.set(this.existing(path), { reach, released });
    return { reached, release };
  }

  // Page tokens handed out so far are refused from now on
  refuseCursor() {
    this.epoch++;
  }

  startPageToken() {
    return String(this.epoch * 1e9 + this.log.length + 1);
  }

  // The log position a start page token names, or null if Drive refuses it
  position(token) {
    const n = Number(token);
    if (!Number.isInteger(n) || n < 1) return null;
    if (Math.floor((n - 1) / 1e9) !== this.epoch) return null;
    return (n - 1) % 1e9;
  }

  // The channels Drive would notify of a change: every one not stopped or
  // expired
  push() {
    const now = Date.now();
    return [...this.channels.values()].filter(
      (channel) => Number(channel.expiration) > now
    );
  }

  // The file's metadata, as the service account sees it
  metadata(id) {
    const item = this.items.get(id);
    const data = {
      kind: "drive#file",
      id,
      name: item.name,
      mimeType: item.mimeType,
      trashed: this.trashed(id),
      explicitlyTrashed: item.trashed,
      createdTime: new Date(item.createdTime).toISOString(),
      modifiedTime: new Date(item.modifiedTime).toISOString(),
      version: String(item.version),
      shared: true,
      ownedByMe: false,
      owners: [{ kind: "drive#user", emailAddress: this.ownerEmail }],
    };
    if (this.shares.has(id)) {
      data.sharedWithMeTime = new Date(this.shares.get(id)).toISOString();
      data.sharingUser = { kind: "drive#user", emailAddress: this.ownerEmail };
    } else {
      data.parents = [item.parent];
    }
    if (item.mimeType !== FOLDER) {
      data.size = String(item.contents.length);
      data.md5Checksum = crypto
        .createHash("md5")
        .update(item.contents)
        .digest("hex");
    }
    return data;
  }

  // The first page of entries, with a token for the next page, or with
  // last(), merged into the answer, on the last page
  page(entries, size, offset, last, pageId = null) {
    const slice = entries.slice(offset, offset + size);
    const next = offset + slice.length;
    if (next >= entries.length) return Object.assign({ items: slice }, last());
    if (!pageId) {
      pageId = "~" + this.pages.size;
      this.pages.set(pageId, { entries, size, last, epoch: this.epoch });
    }
    return { items: slice, nextPageToken: pageId + "." + next };
  }

  continued(token) {
    const match = /^(~\d+)\.(\d+)$/.exec(token || "");
    const page = match && this.pages.get(match[1]);
    if (!page || page.epoch !== this.epoch) return null;
    return this.page(
      page.entries,
      page.size,
      Number(match[2]),
      page.last,
      match[1]
    );
  }

  // Each item changed since position, once, in the order of its latest
  // change, in its state now
  changesSince(position) {
    const latest = new Map();
    for (const entry of this.log.slice(position)) {
      latest.delete(entry.fileId);
      latest.set(entry.fileId, entry);
    }
    return [...latest.values()].map(({ fileId, time }) => {
      const change = { kind: "drive#change", changeType: "file", fileId, time };
      if (!this.items.has(fileId) || !this.visible(fileId))
        return Object.assign(change, { removed: true });
      return Object.assign(change, {
        removed: false,
        file: this.metadata(fileId),
      });
    });
  }

  // The answer to files.list's query, which must be one the client makes
  query(q) {
    q = q.replace(/\s+/g, " ").trim();

    const match = /^'([^']+)' in parents and trashed = false$/.exec(q);
    if (match) {
      const parent = match[1];
      if (!this.items.has(parent) || !this.visible(parent)) return [];
      return this.children(parent)
        .sort((a, b) => b.createdTime - a.createdTime)
        .map((item) => this.metadata(item.id));
    }

    if (
      q ===
      "trashed = false and sharedWithMe = true and mimeType = 'application/vnd.google-apps.folder'"
    ) {
      return [...this.shares.keys()]
        .filter((id) => this.items.has(id) && !this.trashed(id))
        .filter((id) => this.items.get(id).mimeType === FOLDER)
        .sort((a, b) => this.shares.get(b) - this.shares.get(a))
        .map((id) => this.metadata(id));
    }

    throw new Error("Drive fake: no answer for the query " + q);
  }

  // A client like @googleapis/drive's. signal is the one createDriveClient
  // is given (a sync's folder.signal): once it aborts, every call rejects
  // with its reason, as the client's requests do.
  client(signal) {
    const drive = this;

    const check = () => {
      if (signal && signal.aborted) throw signal.reason;
    };

    // The item the service account asks for by ID, or a 404
    const seen = (fileId) => {
      if (!drive.items.has(fileId) || !drive.visible(fileId))
        throw notFound(fileId);
      return fileId;
    };

    const download = async (fileId, { responseType } = {}) => {
      seen(fileId);
      const hold = drive.holds.get(fileId);
      if (hold) {
        drive.holds.delete(fileId);
        hold.reach();
        await hold.released;
        check();
        seen(fileId);
      }
      if (drive.failing.has(fileId))
        throw driveError(503, "backendError", "Backend Error");
      const item = drive.items.get(fileId);
      if (item.mimeType === FOLDER)
        throw driveError(
          403,
          "fileNotDownloadable",
          "Only files with binary content can be downloaded."
        );
      if (responseType === "stream")
        return { data: Readable.from([Buffer.from(item.contents)]) };
      return { data: item.contents.toString() };
    };

    return {
      files: {
        async list({ q, pageSize, pageToken, fields } = {}) {
          check();
          let page;
          if (pageToken) {
            page = drive.continued(pageToken);
            if (!page) throw invalidPageToken();
          } else {
            const size = Math.min(pageSize || LIST_PAGE_SIZE, drive.pageSize);
            page = drive.page(drive.query(q || ""), size, 0, () => ({}));
          }
          return answer(
            {
              kind: "drive#fileList",
              incompleteSearch: false,
              nextPageToken: page.nextPageToken,
              files: page.items,
            },
            fields,
            DEFAULTS.list
          );
        },

        async get({ fileId, fields, alt } = {}, options = {}) {
          check();
          if (alt === "media") return download(fileId, options);
          return answer(drive.metadata(seen(fileId)), fields, DEFAULTS.get);
        },

        async export({ fileId } = {}) {
          check();
          seen(fileId);
          throw driveError(
            400,
            "badRequest",
            "Drive fake: Google Docs are not modelled"
          );
        },

        async create({ requestBody = {}, media, fields } = {}) {
          check();
          const parent = (requestBody.parents || [])[0];
          seen(parent);
          const id =
            requestBody.mimeType === FOLDER
              ? drive.create(parent, requestBody.name, { mimeType: FOLDER })
              : drive.create(parent, requestBody.name, {
                  mimeType: requestBody.mimeType || "text/plain",
                  contents: await readBody(media && media.body),
                });
          return answer(drive.metadata(id), fields, DEFAULTS.get);
        },

        async update({ fileId, requestBody = {}, media, fields } = {}) {
          check();
          seen(fileId);
          const item = drive.items.get(fileId);
          if (requestBody.name !== undefined) {
            item.name = requestBody.name;
            drive.record(fileId, true);
          }
          if (media) drive.setContents(fileId, await readBody(media.body));
          return answer(drive.metadata(fileId), fields, DEFAULTS.get);
        },

        async delete({ fileId } = {}) {
          check();
          seen(fileId);
          drive.items.delete(fileId);
          drive.record(fileId, true);
          return { data: "" };
        },
      },

      changes: {
        async getStartPageToken() {
          check();
          return {
            data: {
              kind: "drive#startPageToken",
              startPageToken: drive.startPageToken(),
            },
          };
        },

        async list({ pageToken, pageSize, fields } = {}) {
          check();
          let page = drive.continued(pageToken);
          if (!page) {
            const position = drive.position(pageToken);
            // Drive's answer to a page token it doesn't take
            if (position === null) throw invalidPageToken();
            const end = drive.startPageToken();
            const size = Math.min(
              pageSize || CHANGES_PAGE_SIZE,
              drive.pageSize
            );
            page = drive.page(drive.changesSince(position), size, 0, () => ({
              newStartPageToken: end,
            }));
          }
          return answer(
            {
              kind: "drive#changeList",
              nextPageToken: page.nextPageToken,
              newStartPageToken: page.newStartPageToken,
              changes: page.items,
            },
            fields,
            DEFAULTS.changes
          );
        },

        async watch({ pageToken, requestBody = {} } = {}) {
          check();
          if (drive.position(pageToken) === null) throw invalidPageToken();
          const channel = {
            kind: "api#channel",
            id: requestBody.id,
            resourceId: "res-" + crypto.randomBytes(6).toString("hex"),
            resourceUri: "https://www.googleapis.com/drive/v3/changes",
            address: requestBody.address,
            expiration: String(requestBody.expiration),
          };
          if (requestBody.token) channel.token = requestBody.token;
          drive.channels.set(channel.id, channel);
          return { data: channel };
        },
      },

      channels: {
        async stop({ requestBody = {} } = {}) {
          check();
          const channel = drive.channels.get(requestBody.id);
          if (!channel || channel.resourceId !== requestBody.resourceId)
            throw driveError(404, "notFound", "Channel not found");
          drive.channels.delete(requestBody.id);
          return { data: "" };
        },
      },

      permissions: {
        async list({ fileId, fields } = {}) {
          check();
          seen(fileId);
          return answer(
            {
              kind: "drive#permissionList",
              permissions: [
                {
                  kind: "drive#permission",
                  id: drive.ownerPermissionId,
                  type: "user",
                  role: "owner",
                  emailAddress: drive.ownerEmail,
                },
                {
                  kind: "drive#permission",
                  id: drive.serviceAccountPermissionId,
                  type: "user",
                  role: "writer",
                  emailAddress: drive.serviceAccountEmail,
                },
              ],
            },
            fields,
            DEFAULTS.permissions
          );
        },

        // The service account taking itself off a shared folder: it sees
        // nothing in it from then on
        async delete({ fileId, permissionId } = {}) {
          check();
          seen(fileId);
          if (
            permissionId !== drive.serviceAccountPermissionId ||
            !drive.shares.has(fileId)
          )
            throw driveError(
              403,
              "insufficientFilePermissions",
              "The user does not have sufficient permissions for this file."
            );
          drive.shares.delete(fileId);
          drive.record(fileId, true);
          return { data: "" };
        },
      },

      about: {
        async get({ fields } = {}) {
          check();
          if (!fields)
            throw driveError(
              400,
              "required",
              "The 'fields' parameter is required for this method."
            );
          return answer(
            {
              kind: "drive#about",
              user: {
                kind: "drive#user",
                permissionId: drive.serviceAccountPermissionId,
                emailAddress: drive.serviceAccountEmail,
              },
            },
            fields,
            DEFAULTS.get
          );
        },
      },
    };
  }
}

module.exports = FakeDrive;
