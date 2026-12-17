// The iCloud adapter for the sync client contract (see ../README). It drives
// the real client (app/clients/icloud, Blot's side, not the macserver)
// against FakeMacserver over an in-process HTTP server, which serves three
// things: the client's site routes, where the macserver's requests arrive
// (/clients/icloud: /upload, /delete, /mkdir, /status), its dashboard routes
// (the setup form), and the fake's own routes, which Blot calls back
// (/macserver). Replaced with stubs (scripts/tests/util/loadWithStubs.js):
// - the config the client reads the macserver's address, the shared secret
//   and Blot's iCloud account from, in each module that reads them (they
//   read it once, when loaded, and none is set in tests): here they point
//   at the fake, with a secret of the spec's own
// - in routes/site/status.js, initialTransfer, validateBlog and syncReport,
//   wrapped to note when the work they start after answering the macserver
//   is done, so notify() and connect() can wait for it. They run unchanged.
// - in init.js, whose hourly sweep retry() runs, the account list
//   (database.iterate) is cut to the spec's blog, so the sweep doesn't walk
//   blogs other specs left connected. Its checks of each blog run as they
//   are.
// The modules between those and the routes are loaded fresh, with the stubs
// above in place of what they require. Everything else is the real code.
const crypto = require("crypto");
const express = require("express");
const http = require("http");
const loadWithStubs = require("../../../../../scripts/tests/util/loadWithStubs");
const Blog = require("../../../../models/blog");
const folderLock = require("../../../../sync/lock");
const syncReport = require("../../../util/syncReport");
const database = require("../../../icloud/database");
const FakeMacserver = require("./fake");

const dir = (file) => require.resolve("../../../icloud/" + file);
const CONFIG = require.resolve("../../../../config");
const SECRET = "contract-" + crypto.randomBytes(8).toString("hex");
const SHARING_LINK = "https://www.icloud.com/iclouddrive/0contractlink#Blog";

// The fake of the spec running now
let current = null;

// What the client is still doing after it answered the macserver: the
// transfer setup starts, and the walk a resync request starts
const work = new Set();
const track = (fn) =>
  function (...args) {
    const promise = (async () => fn.apply(this, args))();
    work.add(promise);
    promise.then(
      () => work.delete(promise),
      () => work.delete(promise)
    );
    return promise;
  };
async function idle() {
  while (work.size) await Promise.allSettled([...work]);
}

// Once the client is done: the work above, and the folder lock let go. A
// route answers the macserver before it releases the lock (routes/site),
// and the release may start more work (the contract's overlap hook)
async function finished(blogID) {
  for (let i = 0; ; i++) {
    await idle();
    if (!(await folderLock.inspect(blogID)).held && !work.size) return;
    if (i === 600)
      throw new Error("iCloud contract: the folder lock is never let go");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

let server = null;
let port = 0;
let modules = null;

function build(base) {
  const config = require(CONFIG);
  const stubConfig = Object.assign({}, config, {
    icloud: Object.assign({}, config.icloud, {
      server_address: base + "/macserver",
      secret: SECRET,
      // Blot's iCloud account, which setup stores beside the link
      email: config.icloud.email || "icloud@example.com",
    }),
  });
  const withConfig = { [CONFIG]: stubConfig };
  const util = (name) => loadWithStubs(dir("sync/util/" + name), withConfig);

  const download = util("download.js");
  const remoteReaddir = util("remoteReaddir.js");
  const remoteRecursiveList = util("remoteRecursiveList.js");

  const fromiCloud = loadWithStubs(dir("sync/fromiCloud.js"), {
    "./util/download": download,
    "./util/remoteReaddir": remoteReaddir,
    "./util/remoteRecursiveList": remoteRecursiveList,
  });
  const toiCloud = loadWithStubs(dir("sync/toiCloud.js"), {
    "./util/remoteUpload": util("remoteUpload.js"),
    "./util/remoteMkdir": util("remoteMkdir.js"),
    "./util/remoteDelete": util("remoteDelete.js"),
    "./util/remoteReaddir": remoteReaddir,
  });
  const initialTransfer = loadWithStubs(dir("sync/initialTransfer.js"), {
    [CONFIG]: stubConfig,
    "./toiCloud": toiCloud,
    "./fromiCloud": fromiCloud,
  });
  const validateBlog = loadWithStubs(dir("sync/validateBlog.js"), {
    "./fromiCloud": fromiCloud,
  });
  const status = loadWithStubs(dir("routes/site/status.js"), {
    "../../sync/initialTransfer": track(initialTransfer),
    "../../sync/validateBlog": track(validateBlog),
    "../../../util/syncReport": Object.assign({}, syncReport, {
      send: track(syncReport.send),
    }),
  });
  const site = loadWithStubs(dir("routes/site/index.js"), {
    "./middleware/authorize": loadWithStubs(
      dir("routes/site/middleware/authorize.js"),
      withConfig
    ),
    "./status": status,
  });
  const disconnect = loadWithStubs(dir("disconnect.js"), withConfig);
  const dashboard = loadWithStubs(dir("routes/dashboard.js"), {
    [CONFIG]: stubConfig,
    "../disconnect": disconnect,
    "../sync/initialTransfer": initialTransfer,
  });

  // The hourly sweep, over the spec's blog alone
  const init = loadWithStubs(dir("init.js"), {
    "./sync/validateBlog": validateBlog,
    "./database": Object.assign({}, database, {
      iterate: (visit) =>
        database.iterate(async (blogID, account) => {
          if (current && blogID === current.blogID)
            await visit(blogID, account);
        }),
    }),
  });

  return { base, site, dashboard, disconnect, init };
}

// One server for the spec file, on the same port each time it is opened:
// the modules keep the address they were loaded with
async function load() {
  if (!server) {
    const app = express();

    app.use("/macserver", (req, res, next) => {
      if (!current) return res.status(503).send("No macserver");
      current.blotRouter(req, res, next);
    });

    app.use("/clients/icloud", (req, res, next) =>
      modules.site(req, res, next)
    );

    // The dashboard's iCloud page for the blog the spec connects
    app.use(
      "/dashboard",
      async (req, res, next) => {
        try {
          req.blog = await Blog.get({ id: req.header("x-contract-blog") });
          res.locals.blog = req.blog;
          res.locals.dashboardBase = "/sites/" + req.blog.handle;
          next();
        } catch (err) {
          next(err);
        }
      },
      (req, res, next) => modules.dashboard(req, res, next)
    );

    server = http.createServer(app);
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    port = server.address().port;
  }

  if (!modules) modules = build(`http://127.0.0.1:${port}`);
  return modules;
}

// options.newPathFirst: the order a rename's two paths reach Blot (see
// ./fake.js), the new path's changes first unless false
module.exports = function createICloudAdapter(options = {}) {
  const fake = new FakeMacserver({
    secret: SECRET,
    newPathFirst: options.newPathFirst !== false,
  });
  let blog = null;
  // Another blog connected to iCloud, whose folder writeOutside writes to
  let outsideBlog = null;

  return {
    name: "iCloud",

    remote: {
      write: (path, contents) => fake.write(path, contents),
      mkdir: (path) => fake.mkdir(path),
      remove: (path) => fake.remove(path),
      move: (from, to) => fake.move(from, to),
      // A file in another blog's folder on the Mac, which the macserver
      // sends with that blog's ID. That blog is connected too, so a change
      // that reached the wrong blog would show
      async writeOutside(path, contents) {
        if (!outsideBlog) {
          outsideBlog = await Blog.create(blog.owner, {
            handle: "contract" + crypto.randomBytes(6).toString("hex"),
          });
          await Blog.set(outsideBlog.id, { client: "icloud" });
          await database.store(outsideBlog.id, {
            sharingLink: SHARING_LINK + "Other",
            setupComplete: true,
            transferringToiCloud: false,
          });
          fake.outsideBlogID = outsideBlog.id;
        }
        fake.writeOutside(path, contents);
      },
      // The macserver's download of the file from iCloud, before it pushes
      // it, and Blot's /download of it in a resync
      fail: (path) => fake.fail(path),
      heal: (path) => fake.heal(path),
      hold: (path) => fake.hold(path),
      // The macserver sends each change as a request of its own: there are
      // no pages (see pending)
      pageSize: Infinity,
      // There is no cursor either. Its nearest match: the watcher misses
      // the next changes, and the macserver asks for a resync
      expireCursor: () => fake.expireCursor(),
    },

    // The dashboard's setup form (routes/dashboard.js, /set-up-folder) asks
    // the macserver to join the shared folder. It answers at once and later
    // tells Blot the link was accepted (/status), which starts the transfer
    // (sync/initialTransfer.js): the blog's folder is copied to iCloud, what
    // iCloud already held is brought in, and the macserver is told to /watch
    async connect(testBlog) {
      const { base } = await load();
      blog = testBlog;
      current = fake;
      fake.blogID = blog.id;
      fake.blot = base + "/clients/icloud";

      const response = await fetch(base + "/dashboard/set-up-folder", {
        method: "POST",
        redirect: "manual",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "x-contract-blog": blog.id,
        },
        body: new URLSearchParams({ sharingLink: SHARING_LINK }).toString(),
      });
      await response.arrayBuffer();
      if (response.status !== 302)
        throw new Error("iCloud contract: setup answered " + response.status);
      if (!fake.setupDone)
        throw new Error("iCloud contract: the macserver was never asked");

      await fake.setupDone;
      await finished(blog.id);

      const account = await database.get(blog.id);
      if (!account || account.setupComplete !== true || !fake.watching)
        throw new Error(
          "iCloud contract: setup did not finish: " + JSON.stringify(account)
        );
    },

    // One batch of macserver requests for every change since the last
    // notify(), then whatever the client started after answering them (a
    // resync's walk and Fix()). While a sync holds the folder lock the batch
    // is only started: its requests wait for the lock in the routes
    // (routes/lock.js), and the notify() that is waiting on that sync waits
    // for the batch too.
    async notify() {
      if (blog && (await folderLock.inspect(blog.id)).held) {
        track(() => fake.notify())();
        return;
      }
      await fake.notify();
      await finished(blog.id);
    },

    // What brings in a file whose change failed: the macserver's resync
    // request walked the folder while the download still failed, and the
    // hourly validation (init.js validateAllBlogs, as runValidation runs it
    // this hour) walks every blog synced in the last hour again
    async retry() {
      const { init } = await load();
      await init.validateAllBlogs({
        idleSlice: new Date().getUTCHours() % 24,
      });
    },

    async disconnect() {
      const { disconnect } = await load();
      await disconnect(blog.id);
      if (!fake.disconnected)
        throw new Error("iCloud contract: the macserver was not told");
    },

    // Before the blog is removed, whose own disconnect would ask the
    // macserver at the address in the real config
    async cleanup() {
      if (!blog) return;
      await idle();
      if (outsideBlog) {
        await database.delete(outsideBlog.id);
        await Blog.set(outsideBlog.id, { client: "" });
        await Blog.remove(outsideBlog.id);
        outsideBlog = null;
      }
      if (await database.get(blog.id)) {
        const { disconnect } = await load();
        await disconnect(blog.id);
      }
      current = null;
      blog = null;
    },

    // The macserver keeps nothing of its own in the blog's folder: its
    // marker (.blot-nested) is in blog_<id>, above the shared folder
    ignored: [],

    pending: {
      pages:
        "iCloud has no pages: the macserver sends each change as a request of its own",
      // sync/fromiCloud.js skips a file whose size matches the remote's
      // (identicalOnRemote), so a resync, the hourly sweep and the daily walk
      // never bring in an edit that kept the size and that the macserver
      // failed to push
      "cursor-reset":
        "a walk skips a same-size edit the macserver failed to push (TODO: Bring in same-size iCloud edits the macserver failed to push)",
    },
  };
};

// Closes the server once the spec file is done
module.exports.close = async function () {
  if (!server) return;
  const closing = server;
  server = null;
  await new Promise((resolve) => {
    closing.close(resolve);
    closing.closeAllConnections();
  });
};
