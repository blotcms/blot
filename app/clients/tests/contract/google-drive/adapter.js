// The Google Drive adapter for the sync client contract (see ../README). It
// drives the real client against FakeDrive: its changes.watch channel and
// webhook, its changes.list reader, the sync (the walk outside the folder
// lock, the targeted apply under it, the downloads and prefetches), the setup
// that finds the shared folder and copies the blog's files into it, the
// hourly validation walk and disconnect. Replaced with stubs
// (scripts/tests/util/loadWithStubs.js):
// - serviceAccount/createDriveClient, which would build a googleapis client
//   from the service account's key: here it builds a client of the fake's
//   own, a new one for every call, so no cached Google client is ever touched
// - config in routes/setup.js, a copy which adds the service account (setup
//   checks the folder is shared with its email as an editor)
// - helper/email in validate.js, so the hourly walk's digest of what it
//   repaired goes nowhere
// - sync/followUps (where the webhook, syncChanges and the sync itself use
//   it), the real queue wrapped so notify() can wait for the syncs it starts
// Everything else is the real code, and the client's records (the account,
// the folder's ID <-> path mapping, the page token, the channel, the dirty
// and recent directories) are the real rows in Redis.
const { AsyncLocalStorage } = require("async_hooks");
const crypto = require("crypto");
const loadWithStubs = require("../../../../../scripts/tests/util/loadWithStubs");
const config = require("../../../../config");
const Blog = require("../../../../models/blog");
const client = require("../../../../models/client");
const database = require("../../../google-drive/database");
const PREFIX = require("../../../google-drive/database/prefix");
const readChanges = require("../../../google-drive/serviceAccount/readChanges");
const watchChanges = require("../../../google-drive/serviceAccount/watchChanges");
const prefetch = require("../../../google-drive/util/prefetch");
const FakeDrive = require("./fake");

const dir = (file) => require.resolve("../../../google-drive/" + file);

// The blog's folder in the owner's My Drive, and a sibling whose name starts
// the same, shared with the service account too, for changes the blog must
// not see
const ROOT = "/Blog Folder";
const OUTSIDE = "/Blog Folder copy";

// The fake of the spec running now
let remote = null;

// A new client of the fake's for every call, carrying the sync's signal
async function createDriveClient(serviceAccountId, { signal } = {}) {
  if (!remote) throw new Error("Google Drive contract: no fake remote");
  if (serviceAccountId !== remote.serviceAccountId)
    throw new Error(
      `No credentials found for service account ${serviceAccountId}`
    );
  return remote.client(signal);
}

// The syncs each notify() starts, followed through the async calls they make
const started = new AsyncLocalStorage();

let modules;

// Loaded once: the follow-up queue registers itself by name
function load() {
  if (modules) return modules;

  // The real follow-up queue, whose runs are collected for notify(). Required
  // lazily by the modules below: followUps leads to the sync, which leads
  // back to followUps.
  const followUps = {
    run(...args) {
      const run = modules.queue.run(...args);
      const runs = started.getStore();
      if (runs) runs.push(run);
      return run;
    },
    arm: (...args) => modules.queue.arm(...args),
    get alarm() {
      return modules.queue.alarm;
    },
  };

  const sync = loadWithStubs(dir("sync/sync.js"), {
    "../serviceAccount/createDriveClient": createDriveClient,
    "./followUps": followUps,
  });
  const index = loadWithStubs(dir("sync/index.js"), { "./sync.js": sync });
  const syncOrThrow = loadWithStubs(dir("sync/syncOrThrow.js"), {
    ".": index,
  });
  const queue = loadWithStubs(dir("sync/followUps.js"), {
    "./syncOrThrow": syncOrThrow,
  });

  const resetToDrive = loadWithStubs(dir("sync/resetToDrive.js"), {
    "../serviceAccount/createDriveClient": createDriveClient,
  });

  const site = loadWithStubs(dir("routes/site.js"), {
    "../sync/followUps": followUps,
  });
  const route = site.stack.find((layer) => layer.route).route.stack[0].handle;

  modules = {
    queue,
    followUps,
    webhook: route,
    syncChanges: loadWithStubs(dir("serviceAccount/syncChanges.js"), {
      "../sync/followUps": followUps,
      "./createDriveClient": createDriveClient,
    }),
    validate: loadWithStubs(dir("validate.js"), {
      "./sync/sync": sync,
      "../../helper/email": { GOOGLE_DRIVE_SYNC_ISSUE: async () => {} },
    }),
    disconnect: loadWithStubs(dir("disconnect.js"), {
      "./serviceAccount/removeFolderAccess": loadWithStubs(
        dir("serviceAccount/removeFolderAccess.js"),
        { "./createDriveClient": createDriveClient }
      ),
    }),
    // Setup with a copy of the config that knows the fake's service account
    setup: (serviceAccount) =>
      loadWithStubs(dir("routes/setup.js"), {
        "../sync/resetToDrive": resetToDrive,
        "../serviceAccount/createDriveClient": createDriveClient,
        "../../../config": Object.assign({}, config, {
          google_drive: Object.assign({}, config.google_drive, {
            service_accounts: [serviceAccount],
          }),
        }),
      }),
  };

  return modules;
}

const inBlog = (path) => ROOT + path;

// What a change reaches the client through (the spec runs every behaviour
// both ways):
// - "changes": the changes.list reader alone, so a reader that reads nothing,
//   or places a change in no blog, fails the spec
// - "both": the reader and Drive's push to the changes.watch channel, as in
//   production. The webhook's sync walks the whole folder, so it brings in
//   whatever the reader missed.
module.exports = function createGoogleDriveAdapter({ via = "both" } = {}) {
  const { webhook, syncChanges, validate, disconnect, setup, queue } = load();

  const id = crypto.randomBytes(6).toString("hex");
  const serviceAccount = {
    client_id: "contract-" + id,
    client_email: `contract-${id}@blot-contract.iam.gserviceaccount.com`,
  };
  const email = `owner-${id}@example.com`;

  const fake = new FakeDrive({
    ownerEmail: email,
    serviceAccountEmail: serviceAccount.client_email,
  });
  fake.serviceAccountId = serviceAccount.client_id;

  let blog = null;

  // How many passes in a row the reader may fail before notify() gives up.
  // A refused page token takes two: the pass Drive refuses, and the pass
  // that starts again from a new token.
  const READER_PASSES = 3;
  // How long one notify() gives the reader before it gives up
  const READER_MS = 10 * 1000;

  // One pass of the service account's changes.list reader (init.js runs it
  // every second), syncing the blogs its changes belong to with syncChanges,
  // as in production. The reader stops once it has stored its new page
  // token. Rejects, naming what went wrong, if a pass of it fails
  // READER_PASSES times in a row, if syncChanges or anything else it calls
  // throws, if it runs past READER_MS, or if the token it keeps is one Drive
  // would refuse.
  async function readChangesOnce() {
    const stop = new AbortController();
    let failures = 0;
    let lastError = null;
    let finished = false;
    const fatal = (err) => {
      lastError = err;
      stop.abort();
    };
    const failed = (err) => {
      lastError = err;
      if (++failures >= READER_PASSES) stop.abort();
    };
    const timer = setTimeout(
      () => fatal(new Error(`still running after ${READER_MS}ms`)),
      READER_MS
    );

    const own = fake.client();
    const watched =
      (fn) =>
      async (...args) => {
        try {
          return await fn(...args);
        } catch (err) {
          failed(err);
          throw err;
        }
      };
    const drive = Object.assign({}, own, {
      changes: Object.assign({}, own.changes, {
        list: watched(own.changes.list),
        getStartPageToken: watched(own.changes.getStartPageToken),
      }),
    });

    try {
      await readChanges(serviceAccount.client_id, drive, stop.signal, {
        pollMs: 0,
        async onChanges(...args) {
          try {
            return await syncChanges(...args);
          } catch (err) {
            fatal(err);
            throw err;
          }
        },
        backoff: {
          refusals: 0,
          reset() {
            finished = true;
            stop.abort();
          },
          next() {
            fatal(new Error("rate limited"));
            return 0;
          },
        },
      });
    } finally {
      clearTimeout(timer);
    }

    if (!finished)
      throw new Error(
        "The Google Drive changes reader failed: " +
          (lastError ? lastError.message : "it stopped early")
      );

    const token = await client.get(
      readChanges.tokenKey(serviceAccount.client_id)
    );
    if (fake.position(token) === null)
      throw new Error(
        `The Google Drive changes reader kept a page token Drive refuses (${token})`
      );
  }

  // Drive's push to a changes.watch channel: a POST to its address
  async function deliver(channel) {
    const match = /\/webhook\/changes\.watch\/([^/]+)$/.exec(channel.address);
    if (!match)
      throw new Error("Unexpected channel address " + channel.address);
    let failed = null;
    await webhook(
      {
        params: { serviceAccountId: match[1] },
        headers: {
          "x-goog-channel-id": channel.id,
          "x-goog-resource-id": channel.resourceId,
          "x-goog-resource-state": "change",
          ...(channel.token ? { "x-goog-channel-token": channel.token } : {}),
        },
      },
      { sendStatus() {} },
      (err) => (failed = err || new Error("webhook fell through"))
    );
    if (failed) throw failed;
  }

  return {
    name: "Google Drive",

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
      // Drive refuses the page tokens it handed out (they never expire)
      expireCursor: () => fake.refuseCursor(),
    },

    // What the dashboard does once a person gives their email
    // (routes/dashboard.js), with the service account's channel set up as
    // init.js does every ten minutes: the account is stored as preparing,
    // setup finds the empty folder the person shared with the service
    // account, checks it may edit it, and copies the blog's files into it
    // (resetToDrive) before it lets syncs in. Then, as in production, the
    // reader already holds a page token when the first change comes, and the
    // service account can see a sibling of the blog's folder (shared once
    // setup has picked the blog's, so setup has only the one to choose)
    async connect(testBlog) {
      blog = testBlog;
      remote = fake;
      await fake.mkdir(ROOT);
      fake.share(ROOT);
      await watchChanges(serviceAccount.client_id, fake.client());
      await Blog.set(blog.id, { client: "google-drive" });
      await database.blog.store(blog.id, {
        email,
        serviceAccountId: serviceAccount.client_id,
        preparing: true,
        startedSetup: Date.now(),
        nonEmptyFolderShared: false,
        nonEditorPermissions: false,
        folderId: null,
        folderName: null,
      });
      await setup(serviceAccount)(
        blog,
        fake.client(),
        email,
        serviceAccount.client_id
      );
      const account = await database.blog.get(blog.id);
      if (!account || account.preparing || !account.folderId)
        throw new Error("Google Drive setup did not finish");
      await fake.mkdir(OUTSIDE);
      fake.share(OUTSIDE);
      await readChangesOnce();
    },

    // The changes.list reader lists the change and syncs the directories it
    // touched, and with via "both", Drive pushes to the changes.watch channel
    // too, whose webhook syncs every blog on the service account. Resolves
    // once every sync they started, and any they queued while running, has
    // finished. A sync that finds the folder lock held leaves a follow-up for
    // the sync holding it, and resolves.
    async notify() {
      const runs = [];
      await started.run(runs, async () => {
        await readChangesOnce();
        if (via === "both")
          for (const channel of fake.push()) await deliver(channel);
      });
      for (let i = 0; i < runs.length; i++) await runs[i];
    },

    // What retries a file a sync failed to download: the sync logs it and
    // carries on, and nothing tries it again until the next change or the
    // hourly validation (validate.js), which walks every blog synced in the
    // last hour
    async retry() {
      await validate.validateAllBlogs();
    },

    // Whether the client paired these bytes with Drive's md5Checksum
    // (util/hashes.js), which lets a walk take a file with them for synced
    async recorded(contents) {
      const hashes = require(dir("util/hashes.js"));
      const sha1 = crypto.createHash("sha1").update(contents).digest("hex");
      return (await hashes.load(blog.id)).get(sha1) !== undefined;
    },

    async disconnect() {
      await disconnect(blog.id);
    },

    // Before the blog is removed, whose own disconnect would build a real
    // Drive client to give up the folder
    async cleanup() {
      if (blog) {
        if (await database.blog.get(blog.id)) await disconnect(blog.id);
        await queue.alarm.cancel(blog.id);
      }
      const sa = serviceAccount.client_id;
      for (const channelId of await database.channel.listByServiceAccount(sa))
        await database.channel.delete(channelId);
      await client.del([
        readChanges.tokenKey(sa),
        `${PREFIX}recent-dirs:${sa}`,
        `${PREFIX}serviceAccountId:${sa}`,
      ]);
      await prefetch.clear();
      remote = null;
      blog = null;
    },

    // Drive for desktop's own files: Windows' folder settings and the
    // folder it stages uploads in
    ignored: ["/desktop.ini", "/.tmp.driveupload/1234"],

    pending: Object.assign(
      {
        // Setup waits until the person shares an empty folder (routes/
        // setup.js skips one that holds anything: "Waiting for invite to
        // empty Google Drive folder"), by design, so there is no connecting
        // to a folder which already has files
        "connect-existing":
          "setup only takes an empty folder, so there is no connecting to one which holds files",
        // Drive refuses a page token with 400 "Invalid Value" on pageToken,
        // which readChanges.js's isInvalidToken doesn't recognise, so the
        // reader keeps the token and fails every pass. TODO: "Let the
        // Google Drive change reader recover from a refused page token".
        "cursor-reset":
          "the changes reader never recovers from a refused page token (TODO: Let the Google Drive change reader recover from a refused page token)",
      },
      via === "changes"
        ? {
            // Even once it recovers, the reader starts again from a new
            // token, and leaves the changes made before it to the webhook
            // and the hourly walk, by design
            "cursor-reset":
              "the changes reader never recovers from a refused page token (TODO: Let the Google Drive change reader recover from a refused page token), and once it does it leaves earlier changes to the webhook, by design",
          }
        : {}
    ),
  };
};
