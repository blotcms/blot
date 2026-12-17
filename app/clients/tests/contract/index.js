// The sync client contract: what every client must do when the folder on its
// remote (Dropbox, Google Drive, iCloud, OneDrive, a Git repository) changes.
// Each behaviour is written once here, in terms of an adapter (see README),
// and a spec file per client (dropbox.js beside this) runs the list against
// that client's adapter and its fake remote. This file declares no specs
// itself, so the CI planner (scripts/tests/ci/plan.js) treats it as a helper.
//
// Each behaviour is { id, title, run(t) }, where t is { adapter, remote,
// blog }. The client is connected to an empty remote before run(t), unless
// the behaviour has connects: true, in which case it connects the client
// itself.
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

// Every file in the blog's folder, dotfiles and placeholders included
async function listFolder(blogID) {
  const paths = [];
  for await (const path of storage.walk(blogID, "/")) paths.push(path);
  return paths.sort();
}

// Whether the folder's storage tells names apart by case only. If not, a
// check that the old spelling of a path is gone can't be made.
async function caseSensitive(blogID, path) {
  return !(await storage.exists(blogID, path.toUpperCase()));
}

// Counts who holds the blog's folder lock (sync/lock.js), which every sync,
// setup, walk and build takes. hook.beforeRelease, if set, runs once, just
// before the next holder lets the lock go. Jasmine removes the spy after the
// spec.
function watchLock(blogID) {
  const state = { held: 0, most: 0, taken: 0, beforeRelease: null };
  const lock = folderLock.lock;

  spyOn(folderLock, "lock").and.callFake(async function (id, options) {
    const handle = await lock.call(this, id, options);
    if (id !== blogID) return handle;

    state.taken++;
    state.held++;
    state.most = Math.max(state.most, state.held);

    const release = handle.release;
    let released = false;
    // The real release always runs, and a hook's error is thrown after it
    handle.release = async function (...args) {
      const hook = state.beforeRelease;
      state.beforeRelease = null;
      let hookError = null;
      try {
        if (hook) await hook();
      } catch (err) {
        hookError = err;
      }
      try {
        const result = await release.apply(this, args);
        if (hookError) throw hookError;
        return result;
      } finally {
        if (!released) {
          released = true;
          state.held--;
        }
      }
    };

    return handle;
  });

  return state;
}

// Rejects with message if promise hasn't settled after ms
function within(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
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
      if (await caseSensitive(t.blog.id, "/posts/a.md"))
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
    id: "folder-move",
    title: "a folder moved remotely moves its posts, without duplicates",
    async run(t) {
      await change(t, async (remote) => {
        await remote.write("/Drafts/one.md", post("One"));
        await remote.write("/Drafts/two.md", post("Two"));
      });
      await expectBuilt(t.blog.id, "/Drafts/one.md", "One");

      await change(t, (remote) => remote.move("/Drafts", "/Published"));
      await expectGone(t.blog.id, "/Drafts/one.md");
      await expectGone(t.blog.id, "/Drafts/two.md");
      await expectBuilt(t.blog.id, "/Published/one.md", "One");
      await expectBuilt(t.blog.id, "/Published/two.md", "Two");

      const Entries = require("../../../models/entries");
      const live = [];
      for (const id of await Entries.getAllIDs(t.blog.id))
        if (await liveEntry(t.blog.id, id)) live.push(id);
      expect(live.sort()).toEqual(["/Published/one.md", "/Published/two.md"]);
    },
  },

  {
    id: "pages",
    title: "a rename split across pages of changes is applied whole",
    async run(t) {
      await change(t, async (remote) => {
        await remote.write("/a.md", post("Paged"));
        await remote.write("/c.md", post("Kept"));
      });

      // One change a page: the removal of /a.md and the arrival of /b.md
      // come in different answers
      t.remote.pageSize = 1;
      await change(t, async (remote) => {
        await remote.move("/a.md", "/b.md");
        await remote.write("/d.md", post("Added"));
      });

      await expectGone(t.blog.id, "/a.md");
      await expectBuilt(t.blog.id, "/b.md", "Paged");
      await expectBuilt(t.blog.id, "/c.md", "Kept");
      await expectBuilt(t.blog.id, "/d.md", "Added");
    },
  },

  {
    id: "cursor-reset",
    title: "an expired cursor leads to a full resync and nothing is lost",
    async run(t) {
      await change(t, async (remote) => {
        await remote.write("/a.md", post("Old"));
        await remote.write("/b.md", post("Removed"));
        await remote.write("/c.md", post("Same"));
      });

      t.remote.expireCursor();
      await change(t, async (remote) => {
        await remote.write("/a.md", post("New"));
        await remote.remove("/b.md");
        await remote.write("/d.md", post("Added"));
      });

      await expectBuilt(t.blog.id, "/a.md", "New");
      await expectGone(t.blog.id, "/b.md");
      await expectBuilt(t.blog.id, "/c.md", "Same");
      await expectBuilt(t.blog.id, "/d.md", "Added");
    },
  },

  {
    id: "outside",
    title: "changes outside the blog's folder are ignored",
    async run(t) {
      await change(t, async (remote) => {
        await remote.writeOutside("/other.md", post("Other"));
        await remote.write("/inside.md", post("Inside"));
      });

      await expectBuilt(t.blog.id, "/inside.md", "Inside");
      await expectGone(t.blog.id, "/other.md");
      expect(await listFolder(t.blog.id)).toEqual(["/inside.md"]);
    },
  },

  {
    id: "connect-existing",
    title:
      "connecting to a remote folder which already has files brings them in",
    connects: true,
    async run(t) {
      await t.remote.write("/existing.md", post("Existing"));
      await t.remote.write("/Notes/nested.md", post("Nested"));

      await t.adapter.connect(t.blog);
      await settle(t.blog.id);

      await expectBuilt(t.blog.id, "/existing.md", "Existing");
      await expectBuilt(t.blog.id, "/Notes/nested.md", "Nested");

      // And it syncs from there on
      await change(t, (remote) => remote.write("/after.md", post("After")));
      await expectBuilt(t.blog.id, "/after.md", "After");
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
        await remote.fail("/bad.md");
      });

      expect((await folderLock.inspect(id)).held)
        .withContext("lock held")
        .toBe(false);
      await expectBuilt(id, "/good.md", "Good");
      await expectGone(id, "/bad.md");
      // No partial or placeholder file, and nothing recorded which would let
      // the client take the file for synced
      expect(await listFolder(id)).toEqual(["/good.md"]);
      if (t.adapter.recorded)
        expect(await t.adapter.recorded(post("Bad")))
          .withContext("the failed file's bytes recorded as synced")
          .toBe(false);

      // The remote recovers, and the client's own retry brings the file in
      await t.remote.heal("/bad.md");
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
      const lock = watchLock(id);
      let second = null;

      // The second change lands once the first sync has done all its
      // looking, just before it lets the lock go, so only the second
      // notification can bring it in
      lock.beforeRelease = async function () {
        await t.remote.write("/second.md", post("Second"));
        second = t.adapter.notify();
        await within(
          second,
          15 * 1000,
          "notify() waited for the lock another sync holds"
        );
      };

      await t.remote.write("/first.md", post("First"));
      await t.adapter.notify();
      expect(second).withContext("the first sync never let go").toBeTruthy();
      await second;
      await settle(id);

      expect(lock.most).withContext("syncs at once").toBe(1);
      expect(lock.taken).toBeGreaterThan(1);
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
