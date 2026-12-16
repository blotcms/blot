// The Dropbox adapter for the sync client contract (see ../README). It drives
// the real client against FakeDropbox: its setup transfer, webhook handler,
// sync, delta, downloads, hourly walk and disconnect. Replaced with stubs
// (scripts/tests/util/loadWithStubs.js):
// - util/loadClient, which would build a dropbox SDK client from the stored
//   account: here it hands back the fake's client with the stored account
// - the retry wrapper's wait between attempts, which is 0 here: a file which
//   keeps failing would otherwise take six seconds of backoff
// - the three setup steps that talk to Dropbox's OAuth and pick the folder
//   (getAccount, createFolder, revokePreviousToken)
// The account itself is the real row in Redis (../../../dropbox/database.js),
// so the webhook finds the blog by its account ID as it does in production.
const crypto = require("crypto");
const loadWithStubs = require("../../../../../scripts/tests/util/loadWithStubs");
const Blog = require("../../../../models/blog");
const Database = require("../../../dropbox/database");
const FakeDropbox = require("./fake");

const dir = (file) => require.resolve("../../../dropbox/" + file);

// The blog's folder on Dropbox, and a sibling whose name starts the same,
// for changes the blog must not see
const ROOT = "/Blog Folder";
const OUTSIDE = "/Blog Folder copy";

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

// util/retry, with no wait between attempts
const realRetry = require(dir("util/retry.js"));
const retry = (fn, options = {}) =>
  realRetry(fn, Object.assign({}, options, { interval: () => 0 }));

let modules;

// Loaded once: the webhook's follow-up sync registers itself by name
function load() {
  if (modules) return modules;

  const download = loadWithStubs(dir("util/download.js"), { "./retry": retry });
  const sync = loadWithStubs(dir("sync/index.js"), {
    "../util/loadClient": loadClient,
    "../util/download": download,
  });
  const resetToBlot = loadWithStubs(dir("sync/reset-to-blot.js"), {
    "../util/loadClient": loadClient,
    "../util/download": download,
  });
  const resetFromBlot = loadWithStubs(dir("sync/reset-from-blot.js"), {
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
    setup: loadWithStubs(dir("routes/setup/index.js"), {
      "./getAccount": async (account) => account,
      "./createFolder": async (account) => {
        const reused = !!remote.idOf(ROOT);
        await remote.mkdir(ROOT);
        return Object.assign(account, {
          folder: ROOT,
          folder_id: remote.idOf(ROOT),
          reused_folder: reused,
        });
      },
      "./revokePreviousToken": async () => {},
      "../../sync/reset-from-blot": resetFromBlot,
      "../../sync/reset-to-blot": resetToBlot,
    }),
    disconnect: loadWithStubs(dir("disconnect.js"), {
      "./util/loadClient": loadClient,
    }),
  };

  return modules;
}

const inBlog = (path) => ROOT + path;

module.exports = function createDropboxAdapter() {
  const { site, init, setup, disconnect } = load();
  const fake = new FakeDropbox();
  let blog = null;

  return {
    name: "Dropbox",

    remote: {
      write: (path, contents) => fake.write(inBlog(path), contents),
      mkdir: (path) => fake.mkdir(inBlog(path)),
      remove: (path) => fake.remove(inBlog(path)),
      move: (from, to) => fake.move(inBlog(from), inBlog(to)),
      writeOutside: (path, contents) => fake.write(OUTSIDE + path, contents),
      // A download is how the client handles a file's change
      fail: (path) => fake.fail(inBlog(path)),
      heal: (path) => fake.heal(inBlog(path)),
      hold: (path) => fake.hold(inBlog(path)),
      set pageSize(size) {
        fake.pageSize = size;
      },
      get pageSize() {
        return fake.pageSize;
      },
      expireCursor: () => fake.expireCursor(),
    },

    // The setup flow after sign-in (routes/setup/index.js): the account is
    // stored, the blog's folder (empty in the specs) is transferred to
    // Dropbox, and a folder which already held files is walked into Blot
    async connect(testBlog) {
      blog = testBlog;
      remote = fake;
      await Blog.set(blog.id, { client: "dropbox" });
      await setup(
        {
          blog,
          account_id: fake.account_id,
          email: "",
          access_token: "contract-token",
          refresh_token: "",
          full_access: false,
        },
        { save() {} }
      );
    },

    // Dropbox's webhook names the account whose folder changed. The handler
    // arms a follow-up, then syncs every blog on the account through it
    // (clients/util/followUpSync): a sync which finds the folder lock held
    // leaves a follow-up to the sync holding it, and resolves.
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

    // Whether the client stored a hash for these bytes (util/hashes.js),
    // which would let it take a file with them for already synced
    async recorded(contents) {
      const hashes = require(dir("util/hashes.js"));
      const sha1 = crypto.createHash("sha1").update(contents).digest("hex");
      return (await hashes.load(blog.id)).get(sha1) !== undefined;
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
      // Dropbox reports a removed or moved folder as one deleted entry,
      // without its files. The sync removes the folder from disk but queues
      // only the folder's own path, and sync/update drops only the entry at
      // that path, so the posts inside stay published until the hourly walk
      // or Fix() (sync/fix/entry-ghosts.js) catches up. TODO: "Unpublish the
      // posts in a folder removed from Dropbox".
      "folder-remove":
        "a removed folder's posts stay published (TODO: Unpublish the posts in a folder removed from Dropbox)",
      "folder-move":
        "a moved folder's posts stay published at the old path (TODO: Unpublish the posts in a folder removed from Dropbox)",
    },
  };
};
