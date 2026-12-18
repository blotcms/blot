// An in-memory macserver for the sync client contract (../index.js). It holds
// one blog's iCloud folder and plays both of the macserver's parts:
// - the requests it sends to Blot (app/clients/icloud/routes/site): one
//   /upload, /delete or /mkdir per change its watcher sees, and a resync
//   (/status with resyncRequested) when a change fails, which notify()
//   sends as one batch for every change made since the last
// - the endpoints Blot calls on it (router()): /setup, /watch, /disconnect,
//   /readdir, /recursiveList, /download, and /upload, /mkdir and /delete for
//   the files Blot writes into the folder itself
// Nothing goes over the network beyond the in-process HTTP server the
// adapter runs. Paths here start with "/" and are the blog's: the macserver
// sends them to Blot without it ("Posts/a.md"), as its watcher has them.
//
// It follows the macserver's own rules (app/clients/icloud/macserver) where
// Blot relies on them:
// - the folder ignores case, as iCloud Drive on the Mac's disk does: a path
//   keeps the case it was created with, and a case-only rename changes it
// - the watcher (watcher/index.js) reports paths, not changes: each path
//   touched since the last batch is looked at as it is now. A path that is
//   gone, or there only in another case (exactCaseViaRealpath), is one
//   /delete, even for a folder with files in it. A folder is a /mkdir if
//   the macserver hasn't sent it before, then a walk that sends the
//   subfolders it doesn't know and every file not pushed since it last
//   changed (a moved folder's files are new to it, so a move is a /delete
//   of the old path and a /mkdir and uploads for the new one; the uploads
//   from the walk of a folder that appeared say fromDirectoryWalk). A file
//   is an /upload unless it is unchanged since its last push
//   (pushedFiles.js)
// - one blog's requests go to Blot one at a time (limiters.js pushInTurn),
//   in the order their actions get to push. Each path is looked at after
//   an await (stat, realpath), so the two paths of a rename can push in
//   either order: newPathFirst (the default) sends the new path's changes
//   before the old path's /delete, the harsher order for a case-only
//   rename on storage that ignores case
// - Blot's own writes into the folder are recorded as pushed, so they are
//   not sent back (blotWrites.js, routes/upload.js), and keep the modified
//   time Blot sends
// - /readdir gives each file's modifiedTime, which a walk compares with
//   when Blot last wrote its copy
// - a change Blot answers with an error is retried, then the macserver asks
//   for a resync at once, while the rest of the batch goes on
//   (watcher/actions.js); a resync already in flight is joined
//   (httpClient/resync.js). 400 and 410 mean Blot doesn't sync the blog,
//   and the change is dropped (httpClient/notSyncing.js)
// - expireCursor() stands for events the watcher missed: the changes made
//   until the next batch are never pushed, and the batch is a resync
//   request instead
// - a file it can't download from iCloud is never pushed: it asks for a
//   resync instead, and Blot's own /download of it fails with a 500
//   (routes/download.js)
// - /readdir leaves out the files shouldIgnoreFile names (routes/readdir.js)
// The least kind answers: it sends every change its watcher sees, system
// files included (the real watcher drops those before Blot hears of them),
// and keeps sending after Blot has asked it to /disconnect (which it does
// only best effort). A file outside the blog's folder is one in another
// connected blog's folder, sent with that blog's ID.
const express = require("express");
const { posix } = require("path");
const shouldIgnoreFile = require("../../../util/shouldIgnoreFile");

// "/Posts/a.md" for "Posts/a.md", "/Posts/" or "/Posts//a.md"
const normalize = (path) => posix.resolve("/", path);
const lower = (path) => normalize(path).toLowerCase();
const parentOf = (path) => posix.dirname(path);
// The path as the macserver sends it to Blot
const relative = (path) => path.slice(1);
const base64 = (path) => Buffer.from(path).toString("base64");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// How often a change Blot answers with an error is sent before the macserver
// asks for a resync (fewer than its withRetries, with no wait between)
const ATTEMPTS = 3;
// A resync request Blot refuses for now (423, 409, 5xx) is sent again after
// 1s, 2s, 4s..., at most this often (httpClient/resync.js: 20 times, up to
// 5 minutes apart)
const RESYNC_ATTEMPTS = 8;
const RESYNC_MAX_DELAY_MS = 8000;

class FakeMacserver {
  constructor({ secret, newPathFirst = true }) {
    this.secret = secret;
    this.newPathFirst = newPathFirst;
    // Events the watcher missed (expireCursor)
    this.missed = false;
    // The resync request in flight, which a later failure joins
    this.resync = null;
    // Set by the adapter: the blog, and where Blot's routes are
    this.blogID = null;
    this.blot = null;
    // The blog's folder: lower-cased path => { path, folder, contents,
    // version, mtime }
    this.items = new Map();
    // Paths touched since the last batch, each once, in the order of its
    // latest change
    this.touched = [];
    // What the macserver has sent Blot (pushedFiles.js): path => version,
    // and the folders it has sent
    this.pushed = new Map();
    this.knownDirs = new Set();
    // A file in another blog's folder: path => contents, and that blog,
    // which the adapter connects
    this.outside = new Map();
    this.outsideBlogID = null;
    this.failing = new Set();
    this.holds = new Map();
    this.clock = 0;
    this.watching = false;
    this.disconnected = false;
    this.setupDone = null;
    this.blotRouter = this.createRouter();
  }

  // The person's changes, in iCloud

  write(path, contents) {
    const p = normalize(path);
    this.ensureParents(p);
    const existing = this.items.get(lower(p));
    if (existing && existing.folder)
      throw new Error("iCloud fake: a folder is at " + p);
    const item = {
      path: existing ? existing.path : p,
      folder: false,
      contents: Buffer.from(contents),
      version: ++this.clock,
      mtime: new Date(),
    };
    this.items.set(lower(p), item);
    this.touch(item.path);
  }

  mkdir(path) {
    const p = normalize(path);
    this.ensureParents(p);
    if (this.items.has(lower(p))) return;
    this.items.set(lower(p), this.folder(p));
    this.touch(p);
  }

  remove(path) {
    const item = this.items.get(lower(path));
    if (!item) return;
    for (const key of this.keysUnder(item.path)) this.items.delete(key);
    this.touch(item.path);
  }

  // Keeps each item's version, as a move keeps a file's size and mtime
  move(from, to) {
    const source = this.items.get(lower(from));
    if (!source) throw new Error("iCloud fake: nothing at " + from);
    const target = normalize(to);
    const moving = this.keysUnder(source.path).map((key) => [
      key,
      this.items.get(key),
    ]);
    for (const [key] of moving) this.items.delete(key);
    if (!this.newPathFirst) this.touch(source.path);
    this.ensureParents(target);
    for (const [, item] of moving) {
      const path = target + item.path.slice(source.path.length);
      this.items.set(lower(path), Object.assign({}, item, { path }));
    }
    this.touch(target);
    if (this.newPathFirst) this.touch(source.path);
  }

  expireCursor() {
    this.missed = true;
  }

  writeOutside(path, contents) {
    this.outside.set(normalize(path), Buffer.from(contents));
  }

  fail(path) {
    this.failing.add(lower(path));
  }

  heal(path) {
    this.failing.delete(lower(path));
  }

  hold(path) {
    let reach;
    let release;
    const reached = new Promise((resolve) => (reach = resolve));
    const released = new Promise((resolve) => (release = resolve));
    this.holds.set(lower(path), { reach, released });
    return { reached, release };
  }

  async waitIfHeld(path) {
    const hold = this.holds.get(lower(path));
    if (!hold) return;
    this.holds.delete(lower(path));
    hold.reach();
    await hold.released;
  }

  folder(path) {
    return { path, folder: true, version: ++this.clock, mtime: new Date() };
  }

  // Makes the folders above path, each a change of its own
  ensureParents(path, { quietly = false } = {}) {
    const parts = path.split("/").filter(Boolean).slice(0, -1);
    let dir = "";
    for (const part of parts) {
      dir += "/" + part;
      const existing = this.items.get(lower(dir));
      if (existing && !existing.folder)
        throw new Error("iCloud fake: a file is at " + dir);
      if (existing) {
        dir = existing.path;
        continue;
      }
      this.items.set(lower(dir), this.folder(dir));
      if (quietly) this.knownDirs.add(dir);
      else this.touch(dir);
    }
  }

  // The keys of path and of everything inside it
  keysUnder(path) {
    const key = lower(path);
    return [...this.items.keys()].filter(
      (other) => other === key || other.startsWith(key + "/")
    );
  }

  childrenOf(dir) {
    const key = lower(dir);
    return [...this.items.values()]
      .filter((item) => lower(parentOf(item.path)) === key)
      .sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  touch(path) {
    this.touched = this.touched.filter((other) => other !== path);
    this.touched.push(path);
  }

  // Forgets path and everything recorded under it (pushedFiles.forgetPath)
  forget(path) {
    for (const other of [...this.pushed.keys()])
      if (other === path || other.startsWith(path + "/"))
        this.pushed.delete(other);
    for (const other of [...this.knownDirs])
      if (other === path || other.startsWith(path + "/"))
        this.knownDirs.delete(other);
  }

  // What the watcher sends for one path it was told of (reconcilePath),
  // added to actions. planned: the folders and file versions the batch
  // already sends, so a folder's walk and its files' own events don't send
  // a file twice
  reconcile(path, actions, planned, fromWalk = false) {
    const item = this.items.get(lower(path));

    if (!item || item.path !== path) {
      actions.push({ action: "delete", path });
      return;
    }

    if (!item.folder) {
      if (
        this.pushed.get(path) !== item.version &&
        planned.files.get(path) !== item.version
      ) {
        planned.files.set(path, item.version);
        actions.push({ action: "upload", path, item, fromWalk });
      }
      return;
    }

    // mkdirAndSyncContents: a folder the macserver hasn't sent, then a walk
    // of what is in it
    // appeared: the folder is new to the macserver, so its files keep
    // mtimes from before it arrived
    const walk = (dir, appeared) => {
      if (!this.knownDirs.has(dir) && !planned.dirs.has(dir)) {
        planned.dirs.add(dir);
        appeared = true;
        actions.push({ action: "mkdir", path: dir });
      }
      for (const child of this.childrenOf(dir)) {
        if (child.folder) walk(child.path, appeared);
        else this.reconcile(child.path, actions, planned, appeared);
      }
    };
    walk(path, false);
  }

  // One batch: every change since the last, sent to Blot one request at a
  // time, then a resync if any failed. Resolves once Blot has answered each.
  async notify() {
    const actions = [];
    const planned = { files: new Map(), dirs: new Set() };
    const missed = this.missed;
    this.missed = false;
    if (!missed)
      for (const path of this.touched) this.reconcile(path, actions, planned);
    this.touched = [];

    // Files in another blog's folder are sent with that blog's ID
    for (const [path, contents] of this.outside)
      actions.push({ action: "upload", path, contents, outside: true });
    this.outside.clear();

    const resyncs = [];
    if (missed) resyncs.push(this.requestResync("the watcher missed events"));

    for (let i = 0; i < actions.length; i++) {
      const { action, path } = actions[i];
      const outcome = await this.send(actions[i], actions.length - i);
      if (outcome === "failed")
        resyncs.push(
          this.requestResync(
            `${action === "delete" ? "remove" : action} for ${relative(path)} failed after retries`
          )
        );
    }

    await Promise.all(resyncs);
  }

  // Sends one change: "sent", "dropped" (Blot won't sync the blog) or
  // "failed" (the macserver then asks for a resync)
  async send({ action, path, item, contents, outside, fromWalk }, pending) {
    const headers = {
      Authorization: this.secret,
      blogID: outside ? this.outsideBlogID : this.blogID,
      pathBase64: base64(relative(path)),
      "x-blot-pending": String(pending),
    };
    let body;

    if (action === "upload") {
      // The macserver downloads the file from iCloud before it pushes it
      // (downloadBirdsVersion.js): one it can't download is never sent
      await this.waitIfHeld(path);
      if (!outside && this.failing.has(lower(path))) return "failed";
      body = outside ? contents : item.contents;
      headers["Content-Type"] = "application/octet-stream";
      headers.modifiedTime = (item ? item.mtime : new Date()).toISOString();
      if (fromWalk) headers.fromDirectoryWalk = "true";
    }

    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      const response = await fetch(this.blot + "/" + action, {
        method: "POST",
        headers,
        body,
      });
      await response.arrayBuffer();

      if (response.ok) {
        if (outside) return "sent";
        if (action === "upload") this.pushed.set(path, item.version);
        if (action === "mkdir") this.knownDirs.add(path);
        if (action === "delete") this.forget(path);
        return "sent";
      }

      if (response.status === 400 || response.status === 410) return "dropped";
    }

    if (action === "delete") this.forget(path);
    return "failed";
  }

  // httpClient/resync.js: retried while Blot answers "not now", and joined
  // by a request made while one is in flight
  requestResync(reason) {
    if (this.resync) return this.resync;
    this.resync = (async () => {
      try {
        for (let attempt = 1; attempt <= RESYNC_ATTEMPTS; attempt++) {
          const response = await this.status({ resyncRequested: true, reason });
          if (response.ok || response.status === 400 || response.status === 410)
            return;
          await wait(Math.min(1000 * 2 ** (attempt - 1), RESYNC_MAX_DELAY_MS));
        }
        throw new Error("iCloud fake: Blot never took the resync request");
      } finally {
        this.resync = null;
      }
    })();
    return this.resync;
  }

  async status(payload) {
    const response = await fetch(this.blot + "/status", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: this.secret,
        blogID: this.blogID,
      },
      body: JSON.stringify(payload),
    });
    await response.arrayBuffer();
    return response;
  }

  // The routes Blot calls on the macserver (macserver/index.js)
  createRouter() {
    const router = express.Router();

    router.use((req, res, next) => {
      if (req.header("Authorization") !== this.secret)
        return res.status(403).send("Unauthorized");
      // rootOf() throws for a blog the Mac has no folder for
      if (req.header("blogID") !== this.blogID)
        return res.status(500).send("No folder for blog");
      next();
    });

    router.use(express.json());
    router.use(express.raw({ type: "application/octet-stream", limit: "1gb" }));

    const pathOf = (req) =>
      normalize(
        Buffer.from(req.header("pathBase64") || "", "base64").toString()
      );

    // Answers at once, then joins the shared folder and tells Blot through
    // /status, as routes/setup.js does
    router.post("/setup", (req, res) => {
      if (!req.header("sharingLink"))
        return res.status(400).send("Missing sharingLink header");
      res.status(202).json({ accepted: true });
      this.setupDone = (async () => {
        await this.status({ setupStage: "Starting" });
        const response = await this.status({
          acceptedSharingLink: true,
          error: null,
          setupErrorReason: null,
          folderName: "Blog Folder",
        });
        if (!response.ok)
          throw new Error("iCloud fake: Blot refused the accepted link");
      })();
    });

    // The transfer is done: what the folder holds now is taken to be in
    // Blot (watcher/index.js watch(), its initial scan)
    router.post("/watch", (req, res) => {
      this.watching = true;
      this.touched = [];
      for (const item of this.items.values()) {
        if (item.folder) this.knownDirs.add(item.path);
        else this.pushed.set(item.path, item.version);
      }
      res.sendStatus(200);
    });

    router.post("/disconnect", (req, res) => {
      this.disconnected = true;
      this.watching = false;
      res.sendStatus(200);
    });

    router.get("/readdir", (req, res) => {
      const dir = pathOf(req);
      const item = this.items.get(lower(dir));
      if (dir !== "/" && !(item && item.folder))
        return res.status(404).send("Folder does not exist");
      res.json(
        this.childrenOf(dir)
          .filter((child) => !shouldIgnoreFile(posix.basename(child.path)))
          .map((child) => ({
            name: posix.basename(child.path),
            isDirectory: child.folder,
            size: child.folder ? undefined : child.contents.length,
            modifiedTime: child.mtime.toISOString(),
          }))
      );
    });

    router.post("/recursiveList", (req, res) => {
      res.status(200).json({ success: true });
    });

    router.get("/download", async (req, res) => {
      const raw = Buffer.from(req.header("pathBase64"), "base64").toString();
      const path = pathOf(req);
      await this.waitIfHeld(path);
      if (this.failing.has(lower(path)))
        return res.status(500).send("Failed to download file " + raw);
      const item = this.items.get(lower(path));
      if (!item || item.folder) return res.status(404).send("File not found");
      res.setHeader("modifiedTime", item.mtime.toISOString());
      res.type("application/octet-stream").send(item.contents);
    });

    // Blot's own changes to the folder, which the watcher then skips
    router.post("/upload", (req, res) => {
      const path = normalize(pathOf(req));
      this.ensureParents(path, { quietly: true });
      const existing = this.items.get(lower(path));
      const item = {
        path: existing ? existing.path : path,
        folder: false,
        contents: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
        version: ++this.clock,
        // The file gets Blot's modified time, cut to the millisecond, as
        // routes/upload.js sets it
        mtime: new Date(parseInt(req.header("modifiedTime"), 10)),
      };
      if (isNaN(item.mtime.getTime()))
        return res.status(400).send("Missing modifiedTime header");
      this.items.set(lower(path), item);
      this.pushed.set(item.path, item.version);
      res.sendStatus(200);
    });

    router.post("/mkdir", (req, res) => {
      const path = pathOf(req);
      this.ensureParents(path, { quietly: true });
      if (!this.items.has(lower(path)))
        this.items.set(lower(path), this.folder(path));
      this.knownDirs.add(this.items.get(lower(path)).path);
      res.sendStatus(200);
    });

    router.post("/delete", (req, res) => {
      const item = this.items.get(lower(pathOf(req)));
      if (item) {
        for (const key of this.keysUnder(item.path)) this.items.delete(key);
        this.forget(item.path);
      }
      res.sendStatus(200);
    });

    return router;
  }
}

module.exports = FakeMacserver;
