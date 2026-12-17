// An in-memory Microsoft Graph for the sync client contract (../index.js). It
// keeps one personal OneDrive and answers, through fetch (the client's
// util/fetch.js, whose impl the adapter replaces), the requests the OneDrive
// client sends: Microsoft's token endpoint and /me for sign-in, the app
// folder, folder creation, uploads, delta queries, item lookups, downloads
// and subscriptions. Nothing goes over the network: a request to any other
// host is recorded in unhandled and fails as an unreachable host would.
// Paths here start at the drive's root, so the app folder is "/Apps/Blot".
//
// Graph's driveItem delta page documents a delta from the drive's root. The
// client asks for one from the site's folder, which personal OneDrive allows,
// so where the page is silent this follows what the client's README recorded
// from a real account, and otherwise the least kind reading.
//
// It follows Graph's own rules where the client relies on them, giving the
// least kind answer its documentation allows:
// - every item has an ID, kept when it is renamed or moved, and personal
//   OneDrive gives it in either case: upper case in delta and lower case
//   when an item is asked for or created
// - a delta from a folder with no token lists the folder itself, then
//   everything inside it, parents first; from a token it lists every change
//   since, with an item once for each time it changed (Graph says the same
//   item may come more than once), always as the item is now
// - a delta lists each changed item's parent hierarchy too (Graph does
//   unless asked not to with deltaExcludeParent), and here that hierarchy
//   runs up to the drive's root, past the folder the delta was asked for:
//   the app folder, /Apps and the root come in every delta that lists a
//   change
// - a change outside the folder is not listed: a delta is scoped to the
//   folder it was asked for. An item moved out of the folder is listed as
//   it is now, with its new parent and that parent's hierarchy, rather than
//   as deleted: the page doesn't say which, and this is the less kind
// - a renamed or moved item comes alone: what is inside a moved folder isn't
//   listed
// - a deleted item has its ID, its parent's ID and the deleted facet, and no
//   name (the page says consumer OneDrive omits only cTag and size; the
//   client's README saw no name on a real account). A deleted folder comes
//   alone, without what was inside it
// - a rename which only changes case is the item with its new name
// - pages hold pageSize items, with an @odata.nextLink; the last has an
//   @odata.deltaLink
// - an expired token (expireCursor) is a 410 resyncChangesApplyDifferences,
//   for the delta link and for a nextLink part way through the pages, with a
//   Location that starts a fresh enumeration
// - a download is a 302 to a pre-authenticated URL, which refuses a request
//   that carries the access token
// - a subscription is only made for a resource the fake knows (the app
//   folder, the drive's root or an item by ID), with changeType "updated",
//   an https notificationUrl and an expiry no more than 42,300 minutes away.
//   notifications() gives one notification for each subscription it still
//   holds which saw a change under its resource since the last call, with the
//   subscription's own clientState and resource
// - errors are { error: { code, message } } with Graph's status
const crypto = require("crypto");
const { posix } = require("path");
const { ofBuffer } = require("../../../onedrive/util/quickXorHash");

const GRAPH = "https://graph.microsoft.com/v1.0";
const LOGIN = "https://login.microsoftonline.com";
const DOWNLOADS = "https://public.contract-download.invalid";

// Graph's longest driveItem subscription
const MAX_SUBSCRIPTION_MS = 42300 * 60 * 1000;

function normalize(path) {
  return posix.resolve("/", path);
}

function graphError(status, code, message, headers = {}) {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: Object.assign({ "Content-Type": "application/json" }, headers),
  });
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: Object.assign({ "Content-Type": "application/json" }, headers),
  });
}

function abortError(signal) {
  if (signal && signal.reason) return signal.reason;
  const err = new Error("This operation was aborted");
  err.name = "AbortError";
  return err;
}

// The bytes of a request body: a string, a Buffer or a Node stream
async function readBody(body) {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (typeof body === "string") return Buffer.from(body);
  if (Buffer.isBuffer(body)) return body;
  if (typeof body.pipe === "function" || body[Symbol.asyncIterator]) {
    const chunks = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  }
  return Buffer.from(String(body));
}

function header(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === "function") return headers.get(name);
  for (const key of Object.keys(headers))
    if (key.toLowerCase() === name) return headers[key];
  return undefined;
}

class FakeGraph {
  constructor() {
    this.driveID = crypto.randomBytes(8).toString("hex").toUpperCase();
    this.account_id = crypto.randomBytes(8).toString("hex");
    // ID key (lower case) -> { id, name, parent (key), folder, contents,
    // modified } for what is there, or { id, parent, deleted: true } for a
    // deleted item Graph still reports
    this.items = new Map();
    // Every change: { key, from }, the ID key of the item it changed and, for
    // a move, the key of the folder it left
    this.events = [];
    this.epoch = 0;
    this.nextID = 101;
    this.pageSize = Infinity;
    this.pages = new Map();
    this.downloads = new Map();
    this.failing = new Set();
    this.holds = new Map();
    this.tokens = new Set();
    // id -> the body the client posted, and whether a change under its
    // resource awaits a notification
    this.subscriptions = new Map();
    this.unhandled = [];

    this.rootKey = this.create(null, "root", true, null, false);
    const apps = this.create(this.rootKey, "Apps", true, null, false);
    this.approotKey = this.create(apps, "Blot", true, null, false);
  }

  // A new item, which isn't listed as a change when quiet
  create(parentKey, name, folder, contents, record = true) {
    const id = this.driveID + "!" + this.nextID++;
    const key = id.toLowerCase();
    this.items.set(key, {
      id,
      name,
      parent: parentKey,
      folder,
      contents: folder ? null : Buffer.from(contents || ""),
      modified: Date.now(),
    });
    if (record) this.changed(key);
    return key;
  }

  // Lists the item as changed, where from is the folder a move took it
  // from, and marks each subscription with the change under its resource
  changed(key, from = null) {
    this.events.push({ key, from });
    const item = this.items.get(key);
    if (!item.deleted) item.modified = Date.now();

    for (const subscription of this.subscriptions.values()) {
      const watched = subscription.watched;
      const under = (at) => at === watched || this.inside(at, watched);
      if (under(key) || (from && under(from))) subscription.changed = true;
    }
  }

  // The folders above an item, from the drive's root down
  ancestors(key) {
    const result = [];
    for (
      let at = this.items.get(key).parent;
      at;
      at = this.items.get(at).parent
    )
      result.unshift(at);
    return result;
  }

  live(key) {
    const item = key && this.items.get(key);
    return item && !item.deleted ? item : null;
  }

  children(key) {
    return [...this.items.entries()]
      .filter(([, item]) => !item.deleted && item.parent === key)
      .map(([childKey]) => childKey);
  }

  // OneDrive's names ignore case
  child(key, name) {
    return this.children(key).find(
      (childKey) =>
        this.items.get(childKey).name.toLowerCase() === name.toLowerCase()
    );
  }

  // The key of the item at a path from the drive's root, or undefined
  lookup(path, from = this.rootKey) {
    let key = from;
    for (const name of normalize(path).split("/").filter(Boolean)) {
      key = this.child(key, name);
      if (!key) return undefined;
    }
    return key;
  }

  // The item's path from the drive's root, or null once it is gone
  pathOf(key) {
    const names = [];
    for (let at = key; at !== this.rootKey; at = this.items.get(at).parent) {
      const item = this.live(at);
      if (!item) return null;
      names.unshift(item.name);
    }
    return "/" + names.join("/");
  }

  // Whether the item is inside the folder, the folder itself excluded.
  // A deleted item counts by its parent.
  inside(key, folderKey) {
    const item = this.items.get(key);
    if (!item) return false;
    for (let at = item.parent; at; at = this.items.get(at).parent) {
      if (at === folderKey) return true;
      if (!this.live(at)) return false;
    }
    return false;
  }

  idOf(path) {
    const key = this.lookup(path);
    return key && this.items.get(key).id;
  }

  // The folders on the way to a path, made where missing. Resolves to the
  // key of the last.
  mkdirp(path, from = this.rootKey) {
    let key = from;
    for (const name of normalize(path).split("/").filter(Boolean)) {
      const existing = this.child(key, name);
      if (existing && !this.items.get(existing).folder)
        throw new Error("Not a folder: " + name);
      key = existing || this.create(key, name, true);
    }
    return key;
  }

  async mkdir(path) {
    this.mkdirp(path);
  }

  // Replaces a file's bytes, keeping its ID and the case it was first given
  put(parentKey, name, contents) {
    const existing = this.child(parentKey, name);
    if (existing) {
      const item = this.items.get(existing);
      if (item.folder) throw new Error("A folder is there: " + name);
      item.contents = Buffer.from(contents);
      this.changed(existing);
      return existing;
    }
    return this.create(parentKey, name, false, contents);
  }

  async write(path, contents) {
    path = normalize(path);
    this.put(this.mkdirp(posix.dirname(path)), posix.basename(path), contents);
  }

  // What was inside a removed folder goes with it, unlisted
  async remove(path) {
    const key = this.lookup(path);
    if (!key) throw new Error("No such item: " + path);
    const { id, parent } = this.items.get(key);
    const doomed = [key];
    for (let i = 0; i < doomed.length; i++)
      doomed.push(...this.children(doomed[i]));
    for (const each of doomed.slice(1)) this.items.delete(each);
    this.items.set(key, { id, parent, deleted: true });
    this.changed(key);
  }

  // The item keeps its ID, and comes alone in the next delta
  async move(from, to) {
    to = normalize(to);
    const key = this.lookup(from);
    if (!key) throw new Error("No such item: " + from);
    const item = this.items.get(key);
    const oldParent = item.parent;
    const parent = this.mkdirp(posix.dirname(to));
    const clash = this.child(parent, posix.basename(to));
    if (clash && clash !== key) throw new Error("Already there: " + to);
    item.parent = parent;
    item.name = posix.basename(to);
    this.changed(key, oldParent === parent ? null : oldParent);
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

  // Delta tokens handed out so far stop working
  expireCursor() {
    this.epoch++;
  }

  // A driveItem as Graph gives it. Personal OneDrive gives IDs in upper
  // case in delta and lower case elsewhere.
  resource(key, lower = false) {
    const item = this.items.get(key);
    const cased = (id) => (lower ? id.toLowerCase() : id);
    const parent = item.parent && this.items.get(item.parent);
    const parentReference = parent
      ? { driveId: this.driveID, driveType: "personal", id: cased(parent.id) }
      : { driveId: this.driveID, driveType: "personal" };

    if (item.deleted)
      return { id: cased(item.id), parentReference, deleted: { state: "" } };

    const when = new Date(item.modified).toISOString();
    const result = {
      id: cased(item.id),
      name: item.name,
      parentReference,
      createdDateTime: when,
      lastModifiedDateTime: when,
      eTag: '"' + item.id + "," + item.modified + '"',
      cTag: '"c:' + item.id + "," + item.modified + '"',
      fileSystemInfo: {
        createdDateTime: when,
        lastModifiedDateTime: when,
      },
    };

    if (key === this.rootKey) result.root = {};
    if (key === this.approotKey) result.specialFolder = { name: "approot" };

    if (item.folder) {
      result.size = 0;
      result.folder = { childCount: this.children(key).length };
    } else {
      result.size = item.contents.length;
      result.file = {
        mimeType: "application/octet-stream",
        hashes: { quickXorHash: ofBuffer(item.contents) },
      };
    }

    return result;
  }

  // Everything in a folder, the folder first and parents before children
  enumerate(folderKey) {
    const keys = [folderKey];
    for (let i = 0; i < keys.length; i++)
      keys.push(...this.children(keys[i]).sort());
    return keys.map((key) => this.resource(key));
  }

  // Each change to the folder or inside it since position, as the item is
  // now, after its parent hierarchy. An item moved out of the folder comes
  // as it is now, outside. What went with a removed folder is gone without
  // a trace.
  changesSince(folderKey, position) {
    const within = (key) => key === folderKey || this.inside(key, folderKey);
    const keys = [];

    for (const { key, from } of this.events.slice(position)) {
      if (!this.items.has(key)) continue;
      if (!within(key) && !(from && this.items.has(from) && within(from)))
        continue;
      keys.push(...this.ancestors(key), key);
    }

    return keys.map((key) => this.resource(key));
  }

  // The folder's delta URL, from token, or from the start without one
  deltaURL(folderKey, token) {
    return (
      GRAPH +
      "/me/drive/items/" +
      encodeURIComponent(this.items.get(folderKey).id) +
      "/delta" +
      (token ? "?token=" + encodeURIComponent(token) : "")
    );
  }

  // One page of a delta, from offset
  page(folderKey, snapshot, offset) {
    const { entries, end, id } = snapshot;
    const slice = entries.slice(offset, offset + this.pageSize);
    const next = offset + slice.length;
    const body = {
      "@odata.context": GRAPH + "/$metadata#Collection(driveItem)",
      value: slice,
    };

    if (next < entries.length) {
      body["@odata.nextLink"] = this.deltaURL(
        folderKey,
        "p." + this.epoch + "." + id + "." + next
      );
    } else {
      body["@odata.deltaLink"] = this.deltaURL(
        folderKey,
        "d." + this.epoch + "." + end
      );
    }

    return json(body);
  }

  delta(folderKey, token) {
    const folder = this.items.get(folderKey);
    if (!folder || folder.deleted)
      return graphError(404, "itemNotFound", "Item not found");

    // The Location starts a fresh enumeration, which the client does anyway
    const resync = () =>
      graphError(
        410,
        "resyncChangesApplyDifferences",
        "Resync required. Replace any local items with the server's version (including deletes) if you're sure that the service was up to date with your local changes when you last synched. Upload any local changes that the server doesn't know about.",
        { Location: this.deltaURL(folderKey) }
      );

    if (!token) return this.firstPage(folderKey, this.enumerate(folderKey));

    const [kind, epoch, ...rest] = token.split(".");
    if (Number(epoch) !== this.epoch) return resync();

    if (kind === "d") {
      const position = Number(rest[0]);
      if (!Number.isInteger(position) || position > this.events.length)
        return graphError(400, "invalidRequest", "Invalid delta token");
      return this.firstPage(folderKey, this.changesSince(folderKey, position));
    }

    if (kind === "p") {
      const snapshot = this.pages.get(rest[0]);
      if (!snapshot || snapshot.folderKey !== folderKey)
        return graphError(400, "invalidRequest", "Invalid delta token");
      return this.page(folderKey, snapshot, Number(rest[1]));
    }

    return graphError(400, "invalidRequest", "Invalid delta token");
  }

  firstPage(folderKey, entries) {
    const id = String(this.pages.size);
    const snapshot = { entries, end: this.events.length, id, folderKey };
    this.pages.set(id, snapshot);
    return this.page(folderKey, snapshot, 0);
  }

  // POST .../children: { name, folder: {}, conflictBehavior }
  createChild(parentKey, body) {
    const behaviour = body["@microsoft.graph.conflictBehavior"] || "fail";
    let name = body.name;
    const existing = this.child(parentKey, name);

    if (existing) {
      if (behaviour === "fail")
        return graphError(
          409,
          "nameAlreadyExists",
          "The specified item name already exists"
        );
      if (behaviour === "rename") {
        let n = 1;
        while (this.child(parentKey, name + " " + n)) n++;
        name = name + " " + n;
      } else if (this.items.get(existing).folder) {
        return json(this.resource(existing, true));
      }
    }

    const key = this.create(parentKey, name, true);
    const resource = this.resource(key, true);
    resource.webUrl = "https://onedrive.live.com/?id=" + resource.id;
    return json(resource, 201);
  }

  // A client like fetch, for util/fetch.js's impl
  fetch() {
    return (url, init = {}) => this.handle(String(url), init);
  }

  async handle(url, init) {
    const { signal } = init;
    if (signal && signal.aborted) throw abortError(signal);

    const method = (init.method || "GET").toUpperCase();
    const body = await readBody(init.body);

    if (url.startsWith(LOGIN + "/")) return this.token(body);
    if (url.startsWith(DOWNLOADS + "/")) return this.serve(url, init);

    if (!url.startsWith(GRAPH + "/")) {
      this.unhandled.push(method + " " + url);
      const err = new TypeError("fetch failed");
      err.code = "ENOTFOUND";
      throw err;
    }

    const auth = header(init.headers, "authorization") || "";
    if (!this.tokens.has(auth.replace(/^Bearer /, "")))
      return graphError(
        401,
        "InvalidAuthenticationToken",
        "Access token is empty or invalid."
      );

    const parsed = new URL(url);
    const path = decodeURIComponent(parsed.pathname.slice("/v1.0".length));
    const query = parsed.searchParams;
    const route = method + " " + path;

    if (route === "GET /me")
      return json({
        id: this.account_id,
        displayName: "Contract",
        userPrincipalName: "contract@example.com",
      });

    if (route === "GET /me/drive/special/approot")
      return json(this.resource(this.approotKey, true));

    if (path === "/subscriptions" && method === "POST")
      return this.subscribe(JSON.parse(body.toString() || "{}"));

    let match = /^\/subscriptions\/([^/]+)$/.exec(path);
    if (match) {
      const subscription = this.subscriptions.get(match[1]);
      if (!subscription)
        return graphError(404, "itemNotFound", "Subscription not found");
      if (method === "DELETE") {
        this.subscriptions.delete(match[1]);
        return new Response(null, { status: 204 });
      }
      if (method === "PATCH") {
        const changes = JSON.parse(body.toString() || "{}");
        const refused = this.refuseExpiry(changes.expirationDateTime);
        if (refused) return refused;
        subscription.body.expirationDateTime = changes.expirationDateTime;
        return json(Object.assign({ id: match[1] }, subscription.body));
      }
    }

    // /me/drive/items/{id}, then optionally :/a/b: and /delta, /children
    // or /content
    match = /^\/me\/drive\/items\/([^/:]+)(?::(\/[^:]*):)?(\/[a-z]+)?$/.exec(
      path
    );

    if (match) {
      const [, id, relative, action = ""] = match;
      const base = this.items.get(id.toLowerCase());
      if (!base || base.deleted)
        return graphError(404, "itemNotFound", "Item not found");
      const baseKey = id.toLowerCase();

      if (method === "PUT" && relative && action === "/content") {
        if (query.get("@microsoft.graph.conflictBehavior") !== "replace")
          return graphError(409, "nameAlreadyExists", "Name already exists");
        const key = this.put(
          this.mkdirp(posix.dirname(relative), baseKey),
          posix.basename(relative),
          body
        );
        return json(this.resource(key, true), 201);
      }

      const key = relative ? this.lookup(relative, baseKey) : baseKey;
      if (!key) return graphError(404, "itemNotFound", "Item not found");

      if (method === "POST" && action === "/children")
        return this.createChild(key, JSON.parse(body.toString() || "{}"));

      if (method === "GET" && action === "/delta")
        return this.delta(key, query.get("token"));

      if (method === "GET" && action === "/content")
        return this.content(key, signal);

      if (method === "GET" && !action) return json(this.resource(key, true));

      if (method === "DELETE" && !action) {
        await this.remove(this.pathOf(key));
        return new Response(null, { status: 204 });
      }
    }

    this.unhandled.push(route);
    return graphError(400, "invalidRequest", "The fake can't answer " + route);
  }

  // The item a subscription's resource names, or undefined
  watchedBy(resource) {
    const path = "/" + String(resource || "").replace(/^\/+/, "");
    if (path === "/me/drive/special/approot") return this.approotKey;
    if (path === "/me/drive/root") return this.rootKey;
    const match = /^\/me\/drive\/items\/([^/]+)$/.exec(path);
    return match
      ? this.live(match[1].toLowerCase()) && match[1].toLowerCase()
      : undefined;
  }

  refuseExpiry(expirationDateTime) {
    const expires = Date.parse(expirationDateTime);
    if (
      !Number.isFinite(expires) ||
      expires <= Date.now() ||
      expires > Date.now() + MAX_SUBSCRIPTION_MS
    )
      return graphError(
        400,
        "ExtensionError",
        "Subscription expiration can only be 42300 minutes in the future."
      );
    return null;
  }

  // POST /subscriptions. Graph would first check the notificationUrl by
  // posting it a validation token, which has nowhere to go here.
  subscribe(body) {
    const watched = this.watchedBy(body.resource);
    if (!watched)
      return graphError(
        400,
        "InvalidRequest",
        "Resource not found or not supported: " + body.resource
      );
    if (body.changeType !== "updated")
      return graphError(
        400,
        "InvalidRequest",
        "driveItem subscriptions only support changeType 'updated'"
      );
    if (!/^https:\/\//.test(body.notificationUrl || ""))
      return graphError(
        400,
        "InvalidRequest",
        "The notificationUrl must be https"
      );
    const refused = this.refuseExpiry(body.expirationDateTime);
    if (refused) return refused;

    const id = crypto.randomUUID();
    this.subscriptions.set(id, { body, watched, changed: false });
    return json(Object.assign({ id }, body), 201);
  }

  // What Graph posts to each notificationUrl now: one notification for each
  // subscription with a change under its resource since the last call
  notifications() {
    const result = [];
    for (const [id, subscription] of this.subscriptions) {
      if (!subscription.changed) continue;
      subscription.changed = false;
      const { body } = subscription;
      if (Date.parse(body.expirationDateTime) <= Date.now()) continue;
      result.push({
        subscriptionId: id,
        clientState: body.clientState,
        changeType: "updated",
        resource: body.resource,
        subscriptionExpirationDateTime: body.expirationDateTime,
        tenantId: "",
      });
    }
    return result;
  }

  // A new access token Graph accepts
  accessToken() {
    const access = "contract-access-" + crypto.randomBytes(6).toString("hex");
    this.tokens.add(access);
    return access;
  }

  // Microsoft's token endpoint: any code or refresh token is good
  token() {
    return json({
      token_type: "Bearer",
      scope: "Files.ReadWrite.AppFolder offline_access User.Read",
      expires_in: 3600,
      access_token: this.accessToken(),
      refresh_token:
        "contract-refresh-" + crypto.randomBytes(6).toString("hex"),
    });
  }

  // GET .../content: a 302 to a URL which serves the bytes as they are now
  async content(key, signal) {
    const item = this.live(key);
    if (!item || item.folder)
      return graphError(404, "itemNotFound", "Item not found");

    const path = (this.pathOf(key) || "").toLowerCase();
    const hold = this.holds.get(path);

    if (hold) {
      this.holds.delete(path);
      hold.reach();
      await new Promise((resolve, reject) => {
        hold.released.then(resolve);
        if (signal)
          signal.addEventListener("abort", () => reject(abortError(signal)), {
            once: true,
          });
      });
    }

    if (this.failing.has(path))
      return graphError(
        500,
        "generalException",
        "An unspecified error has occurred."
      );

    const token = crypto.randomBytes(8).toString("hex");
    this.downloads.set(token, Buffer.from(item.contents));
    return new Response(null, {
      status: 302,
      headers: { Location: DOWNLOADS + "/" + token },
    });
  }

  // The pre-authenticated URL carries its own authorisation
  async serve(url, init) {
    if (header(init.headers, "authorization"))
      return graphError(
        401,
        "InvalidAuthenticationToken",
        "A pre-authenticated download URL takes no Authorization header"
      );
    const token = url.slice(DOWNLOADS.length + 1);
    const contents = this.downloads.get(token);
    if (!contents) return new Response("Not found", { status: 404 });
    this.downloads.delete(token);
    return new Response(contents, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(contents.length),
      },
    });
  }
}

module.exports = FakeGraph;
