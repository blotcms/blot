// The OneDrive adapter for the sync client contract (see ../README). It
// drives the real client against FakeGraph: its setup (sign-in, the site's
// folder, the first transfer and the subscription), webhook handler, delta
// sync, downloads, retries and disconnect. Nothing in the client is replaced:
// every request it sends, to Microsoft's sign-in as well as to Graph, goes
// through util/fetch.js, whose impl (the seam the client's own specs use) is
// the fake's for the length of a spec. The account is the real row in Redis
// (../../../onedrive/database.js), so the webhook finds the blog through its
// subscription as it does in production.
const Blog = require("../../../../models/blog");
const config = require("../../../../config");
const database = require("../../../onedrive/database");
const fetch = require("../../../onedrive/util/fetch");
const setup = require("../../../onedrive/routes/setup");
const site = require("../../../onedrive/routes/site");
const disconnect = require("../../../onedrive/disconnect");
const sync = require("../../../onedrive/sync");
const subscriptions = require("../../../onedrive/subscriptions");
const FakeGraph = require("./fake");

// Taken once, so that an adapter whose cleanup never ran can't leave a later
// one restoring a fake
const ORIGINAL_FETCH = fetch.impl;
const ORIGINAL_CONFIG = config.onedrive;

const APPROOT = "/Apps/Blot";

// The folder a site connected before sits in, for connect-existing
const EARLIER = APPROOT + "/Blog Folder";

module.exports = function createOneDriveAdapter() {
  const fake = new FakeGraph();
  let blog = null;
  // The site's folder on the drive, once known
  let root = null;

  fetch.impl = fake.fetch();
  config.onedrive = Object.assign({}, ORIGINAL_CONFIG, {
    webhook_secret: "contract-secret",
  });

  // Before connect() the blog's folder is the one an earlier connection
  // made, which connect() then reconnects to
  const inBlog = (path) => {
    if (!root) {
      root = EARLIER;
      fake.mkdirp(root);
    }
    return root + path;
  };

  return {
    name: "OneDrive",

    remote: {
      write: (path, contents) => fake.write(inBlog(path), contents),
      mkdir: (path) => fake.mkdir(inBlog(path)),
      remove: (path) => fake.remove(inBlog(path)),
      move: (from, to) => fake.move(inBlog(from), inBlog(to)),
      // A sibling in the app folder: the subscription is on the app folder,
      // so its changes are notified too
      writeOutside: (path, contents) =>
        fake.write(inBlog("") + " copy" + path, contents),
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

    // The setup after sign-in (routes/setup.js): Microsoft's code is traded
    // for tokens, and either a new folder is made for the site and Blot's
    // folder (empty in the specs) transferred to it, or, when the site still
    // has its account from an earlier connection whose sign-in lapsed, that
    // folder is kept and everything in it brought in. Setup never connects
    // to another existing folder: a name already taken gets a new folder
    // beside it. So connect-existing reconnects a site whose folder already
    // holds files, the one way to connect to such a folder.
    async connect(testBlog) {
      blog = testBlog;
      await Blog.set(blog.id, { client: "onedrive" });

      if (root) {
        // What an earlier connection leaves when its sign-in lapses: the
        // account row, with IDs as Graph's POST .../children gave them (in
        // lower case), and the subscription that connection made, which
        // lasts its month whatever happens to the sign-in
        const folder = fake.items.get(fake.lookup(root));
        await database.set(blog.id, {
          account_id: fake.account_id,
          approot_id: fake.idOf(APPROOT).toLowerCase(),
          folder_id: folder.id.toLowerCase(),
          folder: folder.name,
          access_token: fake.accessToken(),
          access_token_expires: Date.now() + 60 * 60 * 1000,
          refresh_token: "contract-refresh",
          delta_link: "",
          last_sync: Date.now(),
        });
        await subscriptions.ensure(blog.id);
        await database.set(blog.id, {
          error_code: 401,
          error_source: "auth",
          error_since: Date.now(),
        });
      }

      await setup(
        { blog, code: "contract-code", redirectUri: "https://blot/auth" },
        { onedrive: {}, save() {} }
      );

      const account = await database.get(blog.id);
      root = fake.pathOf(account.folder_id.toLowerCase());
    },

    // Graph posts what the fake would: a notification, which carries no
    // detail, for each subscription the client made that saw a change under
    // its resource, with the clientState the client gave it. The handler
    // syncs every site on the account through clients/util/followUpSync: a
    // sync which finds the folder lock held leaves a follow-up to the sync
    // holding it, and resolves.
    async notify() {
      await site.handleNotifications(fake.notifications());
    },

    // A sync which fails to download a file saves the delta link for the
    // rest, and keeps the item's ID (sync/retry.js) for the next sync to
    // fetch and try again. With no new change to notify, that next sync is
    // the hourly validation's delta sync (init.js).
    async retry() {
      await sync(blog.id);
    },

    // Whether the client stored a quickXorHash for these bytes
    // (clients/util/remoteHashes), which would let it take a file with them
    // for already synced
    async recorded(contents) {
      const crypto = require("crypto");
      const sha1 = crypto.createHash("sha1").update(contents).digest("hex");
      return (await sync.hashes.load(blog.id)).get(sha1) !== undefined;
    },

    async disconnect() {
      await disconnect(blog.id);
    },

    // Before the blog is removed. The fake still answers until the end, so a
    // disconnect here reaches nothing real.
    async cleanup() {
      try {
        if (blog) {
          if (await database.get(blog.id)) await disconnect(blog.id);
          await site.followUps.alarm.cancel(blog.id);
        }
      } finally {
        fetch.impl = ORIGINAL_FETCH;
        config.onedrive = ORIGINAL_CONFIG;
        blog = null;
      }
      if (fake.unhandled.length)
        throw new Error(
          "The fake Graph was sent requests it can't answer: " +
            fake.unhandled.join(", ")
        );
    },

    // OneDrive keeps nothing of its own in a folder. Dotfiles in general are
    // covered by the contract itself.
    ignored: [],

    pending: {},
  };
};
