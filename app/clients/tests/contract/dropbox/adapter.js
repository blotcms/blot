// The Dropbox adapter for the sync client contract (see ../README). It drives
// the real client, its webhook handler, sync, delta, downloads, hourly walk
// and disconnect, against FakeDropbox. The only module replaced is
// util/loadClient, which would build a dropbox SDK client from the stored
// account: here it hands back the fake's client with the stored account. The
// account itself is the real row in Redis (../../../dropbox/database.js), so
// the webhook finds the blog by its account ID as it does in production.
const loadWithStubs = require("../../../../../scripts/tests/util/loadWithStubs");
const Blog = require("../../../../models/blog");
const Database = require("../../../dropbox/database");
const FakeDropbox = require("./fake");

const dir = (file) => require.resolve("../../../dropbox/" + file);

// The fake of the spec running now
let remote = null;

async function loadClient(blogID, options = {}) {
  const account = await Database.get(blogID);
  if (!account)
    return {
      error: new Error("No Dropbox account"),
      client: null,
      account: undefined,
    };
  if (!remote) throw new Error("Dropbox contract: no fake remote");
  return { error: null, client: remote.client(options.signal), account };
}

let modules;

// Loaded once: the webhook's follow-up sync registers itself by name
function load() {
  if (modules) return modules;

  const sync = loadWithStubs(dir("sync/index.js"), {
    "../util/loadClient": loadClient,
  });
  const resetToBlot = loadWithStubs(dir("sync/reset-to-blot.js"), {
    "../util/loadClient": loadClient,
  });

  modules = {
    sync,
    site: loadWithStubs(dir("routes/site.js"), { "../sync": sync }),
    init: loadWithStubs(dir("init.js"), {
      "./sync": sync,
      "./sync/reset-to-blot": resetToBlot,
      "./util/loadClient": loadClient,
    }),
    disconnect: loadWithStubs(dir("disconnect.js"), {
      "./util/loadClient": loadClient,
    }),
  };

  return modules;
}

module.exports = function createDropboxAdapter() {
  const { site, init, disconnect } = load();
  const fake = new FakeDropbox();
  let blog = null;

  return {
    name: "Dropbox",

    remote: {
      write: (path, contents) => fake.write(path, contents),
      mkdir: (path) => fake.mkdir(path),
      remove: (path) => fake.remove(path),
      move: (from, to) => fake.move(from, to),
      fail: (path) => fake.fail(path),
      heal: (path) => fake.heal(path),
      hold: (path) => fake.hold(path),
      get listings() {
        return fake.listings;
      },
    },

    // As setup leaves a blog whose folder has just been transferred: the
    // account stored with the cursor for the (empty) folder as it is now
    async connect(testBlog) {
      blog = testBlog;
      remote = fake;
      await Database.set(blog.id, {
        account_id: fake.account_id,
        email: "",
        access_token: "contract-token",
        refresh_token: "",
        error_code: 0,
        last_sync: Date.now(),
        full_access: false,
        folder: "",
        folder_id: "",
        cursor: fake.latestCursor(),
        transfer_pending: false,
      });
      await Blog.set(blog.id, { client: "dropbox" });
    },

    // Dropbox's webhook names the account whose folder changed. The handler
    // arms a follow-up, then syncs every blog on the account through it
    // (clients/util/followUpSync): a sync which finds the folder lock held
    // leaves the follow-up to run once it is free. Resolves once the handler
    // has done everything it does for this notification.
    async notify() {
      const { synced } = await site.handleWebhook([fake.account_id]);
      await synced;
    },

    // What retries a file a webhook sync failed to download: that sync logs
    // the failure and moves its cursor on, and the hourly validation walks
    // the folder (resetToBlotWithLock) for every blog synced in the last
    // hour, downloading whatever differs.
    async retry() {
      await init.resetToBlotWithLock(blog.id, function () {});
    },

    async disconnect() {
      await disconnect(blog.id);
    },

    // Before the blog is removed, whose own disconnect would reach the real
    // Dropbox to revoke the token
    async cleanup() {
      if (!blog) return;
      if (await Database.get(blog.id)) await disconnect(blog.id);
      await site.followUps.alarm.cancel(blog.id);
      remote = null;
      blog = null;
    },

    // Dropbox's own files, which a person never writes but the app folder can
    // hold. Dotfiles in general are covered by the contract itself. macOS's
    // "Icon\r" belongs here too, but it syncs: shouldIgnoreFile trims the
    // path before it looks for the name (TODO: "Stop macOS folder icon files
    // syncing"). Add "/Icon\r" back with that fix.
    ignored: ["/.dropbox", "/.dropbox.cache/entry.md"],

    pending: {
      // Dropbox reports a removed folder as one deleted entry, without its
      // files. The sync removes the folder from disk but queues only the
      // folder's own path, and sync/update drops only the entry at that
      // path, so the posts inside stay published until the hourly walk or
      // Fix() (sync/fix/entry-ghosts.js) catches up. TODO: "Unpublish the
      // posts in a folder removed from Dropbox".
      "folder-remove":
        "a removed folder's posts stay published (TODO: Unpublish the posts in a folder removed from Dropbox)",
    },
  };
};
