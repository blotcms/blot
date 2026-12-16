// The sync client contract: what every client must do when the folder on its
// remote (Dropbox, Google Drive, iCloud, OneDrive, a Git repository) changes.
// Each behaviour is written once here, in terms of an adapter (see README),
// and a spec file per client (dropbox.js beside this) runs the list against
// that client's adapter and its fake remote. This file declares no specs
// itself, so the CI planner (scripts/tests/ci/plan.js) treats it as a helper.
const Entry = require("../../../models/entry");
const storage = require("../../../storage/folder");
const buildQueue = require("../../../sync/buildQueue");
const folderLock = require("../../../sync/lock");
const Blog = require("../../../models/blog");

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A post whose text says which version it is
const post = (text) => "Title: " + text + "\n\n" + text + "\n";

// Builds everything the client queued (sync/buildQueue). A sync builds a
// slice before it releases the lock and leaves the rest to the queue's alarm,
// which nothing polls in a spec.
async function settle(blogID) {
  for (let i = 0; i < 100 && (await buildQueue.size(blogID)); i++) {
    await buildQueue.run(blogID);
    if (await buildQueue.size(blogID)) await wait(50);
  }
  expect(await buildQueue.size(blogID))
    .withContext("builds still queued")
    .toBe(0);
}

async function liveEntry(blogID, path) {
  const entry = await Entry.get(blogID, path);
  return entry && !entry.deleted ? entry : null;
}

async function expectBuilt(blogID, path, text) {
  expect(await storage.exists(blogID, path))
    .withContext(path + " on disk")
    .toBe(true);
  const entry = await liveEntry(blogID, path);
  expect(entry)
    .withContext(path + " built")
    .toBeTruthy();
  if (entry && text) expect(entry.html).toContain(text);
}

async function expectGone(blogID, path) {
  expect(await storage.exists(blogID, path))
    .withContext(path + " on disk")
    .toBe(false);
  expect(await liveEntry(blogID, path))
    .withContext(path + " still built")
    .toBeFalsy();
}

// The live entries whose path is path in any case
async function entriesIgnoringCase(blogID, path) {
  const Entries = require("../../../models/entries");
  const ids = await Entries.getAllIDs(blogID);
  const matching = ids.filter((id) => id.toLowerCase() === path.toLowerCase());
  const entries = await Promise.all(
    matching.map((id) => liveEntry(blogID, id))
  );
  return entries.filter(Boolean).map((entry) => entry.path);
}

// Changes the remote, tells the client, and waits for the builds
async function change(t, fn) {
  await fn(t.remote);
  await t.adapter.notify();
  await settle(t.blog.id);
}

// The files the clients share a rule for skipping (clients/util/
// shouldIgnoreFile.js): operating system and editor files
const SYSTEM_FILES = [
  "/.DS_Store",
  "/Thumbs.db",
  "/drafts/.DS_Store",
  "/.git/config",
  "/notes.md~",
  "/~$report.docx",
];

const behaviours = [
  {
    id: "add",
    title: "a file added remotely is synced and built",
    async run(t) {
      await change(t, (remote) => remote.write("/hello.md", post("Hello")));
      await expectBuilt(t.blog.id, "/hello.md", "Hello");
    },
  },

  {
    id: "modify",
    title: "a file modified remotely is updated",
    async run(t) {
      await change(t, (remote) => remote.write("/hello.md", post("First")));
      await change(t, (remote) => remote.write("/hello.md", post("Second")));
      await expectBuilt(t.blog.id, "/hello.md", "Second");
      expect((await storage.read(t.blog.id, "/hello.md")).toString()).toBe(
        post("Second")
      );
    },
  },

  {
    id: "remove",
    title: "a file removed remotely is removed",
    async run(t) {
      await change(t, (remote) => remote.write("/hello.md", post("Hello")));
      await change(t, (remote) => remote.remove("/hello.md"));
      await expectGone(t.blog.id, "/hello.md");
    },
  },

  {
    id: "move",
    title: "a file renamed or moved remotely is moved",
    async run(t) {
      await change(t, (remote) => remote.write("/draft.md", post("Moving")));
      await change(t, (remote) => remote.move("/draft.md", "/posts/final.md"));
      await expectGone(t.blog.id, "/draft.md");
      await expectBuilt(t.blog.id, "/posts/final.md", "Moving");
    },
  },

  {
    // 15 Nov 2026: a case-only rename lost entries in production (see
    // sync/fix/entry-ghosts.js)
    id: "case-rename",
    title: "a folder renamed remotely in case only keeps its entries",
    async run(t) {
      await change(t, (remote) => remote.write("/Posts/a.md", post("Cased")));
      await expectBuilt(t.blog.id, "/Posts/a.md", "Cased");

      await change(t, (remote) => remote.move("/Posts", "/posts"));

      expect(await entriesIgnoringCase(t.blog.id, "/posts/a.md")).toEqual([
        "/posts/a.md",
      ]);
      await expectBuilt(t.blog.id, "/posts/a.md", "Cased");
      expect(await storage.exists(t.blog.id, "/Posts/a.md")).toBe(false);
    },
  },

  {
    id: "folder-add",
    title: "a folder added remotely brings its files",
    async run(t) {
      await change(t, async (remote) => {
        await remote.mkdir("/Photos");
        await remote.write("/Photos/one.md", post("One"));
        await remote.write("/Photos/two.md", post("Two"));
      });
      await expectBuilt(t.blog.id, "/Photos/one.md", "One");
      await expectBuilt(t.blog.id, "/Photos/two.md", "Two");
    },
  },

  {
    id: "folder-remove",
    title: "a folder removed remotely takes its files and their entries",
    async run(t) {
      await change(t, async (remote) => {
        await remote.write("/Photos/one.md", post("One"));
        await remote.write("/Photos/two.md", post("Two"));
      });
      await expectBuilt(t.blog.id, "/Photos/one.md", "One");

      await change(t, (remote) => remote.remove("/Photos"));
      await expectGone(t.blog.id, "/Photos/one.md");
      await expectGone(t.blog.id, "/Photos/two.md");
      expect(await storage.exists(t.blog.id, "/Photos")).toBe(false);
    },
  },

  {
    id: "failure",
    title:
      "a remote error on one file leaves no half state, frees the lock and is retried",
    async run(t) {
      const id = t.blog.id;

      await change(t, async (remote) => {
        await remote.write("/good.md", post("Good"));
        await remote.write("/bad.md", post("Bad"));
        remote.fail("/bad.md");
      });

      expect((await folderLock.inspect(id)).held)
        .withContext("lock held")
        .toBe(false);
      await expectBuilt(id, "/good.md", "Good");
      await expectGone(id, "/bad.md");

      // The remote recovers, and the client's own retry brings the file in
      t.remote.heal("/bad.md");
      await t.adapter.retry();
      await settle(id);

      expect((await folderLock.inspect(id)).held)
        .withContext("lock held")
        .toBe(false);
      await expectBuilt(id, "/bad.md", "Bad");
      await expectBuilt(id, "/good.md", "Good");
    },
  },

  {
    id: "overlap",
    title: "overlapping change notifications are serialised, not lost",
    async run(t) {
      const id = t.blog.id;

      await t.remote.write("/first.md", post("First"));
      const held = t.remote.hold("/first.md");
      const first = t.adapter.notify();

      // The first sync holds the folder lock, part way through
      await held.reached;
      expect((await folderLock.inspect(id)).held)
        .withContext("lock held")
        .toBe(true);

      await t.remote.write("/second.md", post("Second"));
      const listings = t.remote.listings;
      const second = t.adapter.notify();

      // The second notification doesn't start a sync of its own alongside
      await Promise.race([second, wait(500)]);
      expect(t.remote.listings)
        .withContext("a second sync ran alongside")
        .toBe(listings);

      held.release();
      await Promise.all([first, second]);
      await settle(id);

      expect((await folderLock.inspect(id)).held)
        .withContext("lock held")
        .toBe(false);
      await expectBuilt(id, "/first.md", "First");
      await expectBuilt(id, "/second.md", "Second");
    },
  },

  {
    id: "disconnect",
    title: "disconnecting stops syncing and leaves the folder intact",
    async run(t) {
      const id = t.blog.id;

      await change(t, (remote) => remote.write("/kept.md", post("Kept")));
      await t.adapter.disconnect();

      expect((await Blog.get({ id })).client).toBe("");
      await expectBuilt(id, "/kept.md", "Kept");

      await change(t, async (remote) => {
        await remote.write("/later.md", post("Later"));
        await remote.remove("/kept.md");
      });

      await expectGone(id, "/later.md");
      await expectBuilt(id, "/kept.md", "Kept");
    },
  },

  {
    id: "ignored",
    title: "system files, the client's own files and dotfiles are skipped",
    async run(t) {
      const id = t.blog.id;
      const ignored = SYSTEM_FILES.concat(t.adapter.ignored || []);

      await change(t, async (remote) => {
        for (const path of ignored) await remote.write(path, "ignored");
        await remote.write("/.hidden.md", post("Hidden"));
        await remote.write("/visible.md", post("Visible"));
      });

      await expectBuilt(id, "/visible.md", "Visible");
      for (const path of ignored) await expectGone(id, path);
      // A dotfile may sit in the folder, but is never published
      expect(await liveEntry(id, "/.hidden.md")).toBeFalsy();
    },
  },
];

module.exports = { behaviours, settle, post };
