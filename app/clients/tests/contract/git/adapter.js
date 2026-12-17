// The Git adapter for the sync client contract (see ../README). The remote is
// a real clone of the blog's repository, in a temporary directory, driven with
// the git binary as a customer's machine would (../../../git/tests/setup/
// client.js), and the blog's repository is the client's own: the git store
// (a memory object store per blog, as the git client's specs use), served by
// the client's real routes on a local HTTP server. write, mkdir, remove and
// move edit the clone's working tree; notify() commits everything since the
// last notify and pushes it, one push per notify, so the client's post-push
// sync (routes.js, followUpSync, sync.js, served/sync.js, materialize.js)
// runs as it does in production.
//
// Replaced with stubs (scripts/tests/util/loadWithStubs.js): only the store's
// reader inside served/sync.js, so fail() and hold() can stop the read of one
// file's blob (reader.stream), which is where the sync fetches a file's
// change. git/sync.js requires served/sync.js when each sync runs, so the
// stubbed copy is put in its place in require.cache for the spec and the real
// one put back in cleanup(). Everything else is the real code.
const crypto = require("crypto");
const fs = require("fs-extra");
const path = require("path");
const http = require("http");
const { format } = require("url");
const Express = require("express");
const loadWithStubs = require("../../../../../scripts/tests/util/loadWithStubs");
const config = require("../../../../config");
const tempDir = require("../../../../helper/tempDir");
const client = require("../../../../models/client");
const Blog = require("../../../../models/blog");
const User = require("../../../../models/user");
const folderLock = require("../../../../sync/lock");
const alarm = require("../../../../helper/alarm");
const Client = require("../../../git/tests/setup/client");
const setClient = require("../../../util/setClient");

const dir = (file) => require.resolve("../../../git/" + file);

const create = require(dir("create.js"));
const database = require(dir("database.js"));
const repo = require(dir("repo.js"));
const disconnect = require(dir("disconnect.js"));
const context = require(dir("served/context.js"));
const upkeep = require(dir("served/upkeep.js"));
const removal = require(dir("served/remove.js"));
const { createMemoryStore } = require(dir("store/index.js"));
const realCreateReader = require(dir("store/reader.js"));

// The follow-up sync routes.js arms for each push (clients/util/
// followUpSync), by its name in Redis: a handle on it to take back whatever a
// spec leaves, and the flag a push sets when it finds a sync running
const followUps = alarm("git-follow-up-sync", async function () {});
const dirtyKey = (blogID) => "sync:follow-up:dirty:git:" + blogID;

// How long notify() and retry() wait for the client
const TIMEOUT = 40 * 1000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A blob's ID in git, so a file's read can be found by its bytes
function blobID(bytes) {
  return crypto
    .createHash("sha1")
    .update("blob " + bytes.length + "\0")
    .update(bytes)
    .digest("hex");
}

// Whether a path is inside a .git directory, which git can't commit
function inGitDirectory(file) {
  return file.split("/").some((part) => part.toLowerCase() === ".git");
}

function listen(app) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
    server.on("error", reject);
  });
}

module.exports = function createGitAdapter() {
  const root = fs.mkdtempSync(path.join(tempDir(), "git-contract-"));
  const workTree = path.join(root, "clone");
  fs.ensureDirSync(workTree);

  // blob ID => { error } or { reach, released }
  const failing = new Map();
  const holds = new Map();

  // When a sync last failed (served/sync.js threw), for notify()
  let lastFailure = 0;

  // The store's reader, with the read of a held or failing blob stopped
  function createReader(options) {
    const reader = realCreateReader(options);
    return Object.assign({}, reader, {
      async stream(oid, ...rest) {
        const hold = holds.get(oid);
        if (hold) {
          holds.delete(oid);
          hold.reach();
          await hold.released;
        }
        if (failing.has(oid))
          throw Object.assign(
            new Error("Git contract: the store could not read " + oid),
            { code: "EIO" }
          );
        return reader.stream(oid, ...rest);
      },
    });
  }

  const stubbedSync = loadWithStubs(dir("served/sync.js"), {
    "../store/reader": createReader,
  });

  // The git store, as the git client's own specs set it up
  // (../../../git/tests/setup/index.js): a memory object store per blog, and
  // the cache in this spec's temporary directory
  const savedStoreConfig = Object.assign({}, config.git_store);
  config.git_store.cache_directory = path.join(root, "store-cache");
  config.git_store.cache_bytes = 256 * 1024 * 1024;
  config.git_store.min_free_percent = 0;
  const stores = {};
  context._setObjectStore(
    (blogID) => (stores[blogID] = stores[blogID] || createMemoryStore())
  );

  // Put where git/sync.js finds it, for this spec only. Last, so nothing
  // above can throw with it in place: cleanup() puts the real one back
  const servedSyncPath = dir("served/sync.js");
  require(servedSyncPath);
  const cached = require.cache[servedSyncPath];
  const realServedSync = cached.exports;
  cached.exports = async function (...args) {
    try {
      return await stubbedSync(...args);
    } catch (err) {
      lastFailure = Date.now();
      throw err;
    }
  };

  let blog = null;
  let server = null;
  let local = null;

  const abs = (file) => path.join(workTree, file);
  const git = (args) => Client.run(args, { cwd: workTree });

  async function blobOf(file) {
    return blobID(await fs.readFile(abs(file)));
  }

  // Waits until test() resolves true, polling
  async function until(test, message) {
    const deadline = Date.now() + TIMEOUT;
    while (!(await test())) {
      if (Date.now() > deadline) throw new Error("Git contract: " + message);
      await wait(25);
    }
  }

  // Commits everything in the working tree since the last commit, if
  // anything changed. Resolves whether it made a commit.
  async function commitAll() {
    await git(["add", "--all"]);
    const staged = await Client.attempt(["diff", "--cached", "--quiet"], {
      cwd: workTree,
    });
    if (staged.code === 0) return false;
    await git(["commit", "--quiet", "--message", "Contract change"]);
    return true;
  }

  // Whether the client has applied master: no sync holds the lock or is
  // waiting to run again, and the commit it last applied is the store's
  // master (seen as the customer sees it, with ls-remote)
  async function applied() {
    if ((await folderLock.inspect(blog.id)).held) return false;
    if (await client.exists(dirtyKey(blog.id))) return false;
    const done = await database.getApplied(blog.id);
    return !!done && done === (await local.remoteHead());
  }

  const remote = {
    write: async (file, contents) => {
      // Git can't commit a path inside a .git directory, so a customer can
      // never push one (and materialize.js would skip it): nothing to write
      if (inGitDirectory(file)) return;
      await fs.outputFile(abs(file), contents);
    },

    // Git has no empty folders: a folder reaches the repository with the
    // files written into it
    mkdir: (file) => fs.ensureDir(abs(file)),

    // Staged with everything else by the next notify()
    remove: (file) => fs.remove(abs(file)),

    // git mv, so a rename only in case is recorded on a disk which ignores
    // case too. In two steps, through a name of its own, for that case.
    //
    // Pulled first, as a customer would before reorganising: Blot commits
    // files of its own into folders (a draft's preview), and a folder renamed
    // without them would conflict with those commits at the next pull (git
    // asks where a file added inside a renamed folder belongs). TODO: "Stop
    // a renamed Drafts folder conflicting with its previews in Git".
    move: async (from, to) => {
      await git(["add", "--all"]);
      if (local) await git(["pull", "--rebase", "--autostash", "--quiet"]);
      await fs.ensureDir(path.dirname(abs(to)));
      const source = from.slice(1);
      const target = to.slice(1);
      if (source.toLowerCase() === target.toLowerCase()) {
        const between = source + ".contract-rename";
        await git(["mv", source, between]);
        await git(["mv", between, target]);
      } else {
        await git(["mv", source, target]);
      }
    },

    // The file's blob, by its bytes as they are now: a read of the same
    // bytes at another path stops too
    fail: async (file) => failing.set(await blobOf(file), true),
    heal: async (file) => failing.delete(await blobOf(file)),
    hold: async (file) => {
      let reach;
      let release;
      const reached = new Promise((resolve) => (reach = resolve));
      const released = new Promise((resolve) => (release = resolve));
      holds.set(await blobOf(file), { reach, released });
      return { reached, release };
    },

    // Git's cursor is the commit the client last applied
    // (blog:<id>:git:applied): lost, as when the record goes or a force push
    // rewrites the history it named, the next sync diffs from nothing
    expireCursor: () => database.removeApplied(blog.id),
  };

  return {
    name: "Git",
    remote,

    // As the dashboard does (setClientToGit in the git client's specs): the
    // blog is set to git and its repository made in the store from its
    // folder. A customer then clones it, or, with an existing repository
    // (files in the working tree already), points it at Blot and force
    // pushes, as /how/sync/git says.
    async connect(testBlog) {
      blog = testBlog;

      server = await listen(
        Express().use("/clients/git", require(dir("routes.js")).site)
      );

      // As the dashboard's POST /create does (routes.js)
      await setClient(blog, "git");
      await create(blog);

      const user = await User.getById(blog.owner);
      const token = await database.getToken(blog.owner);
      const url = format({
        auth: user.email + ":" + token,
        protocol: "http",
        hostname: "127.0.0.1",
        port: server.address().port,
        pathname: "/clients/git/end/" + blog.handle + ".git",
      });

      const options = {
        directory: workTree,
        url,
        port: server.address().port,
        blogID: blog.id,
      };

      if (!(await fs.readdir(workTree)).length) {
        local = await Client.clone(options);
        return;
      }

      local = new Client(options);
      await git(["init", "--quiet"]);
      await git(["symbolic-ref", "HEAD", "refs/heads/master"]);
      await git(["remote", "add", "origin", options.url]);
      await commitAll();
      await git(["push", "--force", "--set-upstream", "origin", "master"]);
      await until(applied, "the first push was not applied");
    },

    // Commits every change since the last notify() and pushes it: one push.
    // Resolves once the client has applied it, or, if a sync already held
    // the folder lock, once the push has left it a follow-up (the dirty flag
    // routes.js's followUpSync sets), or once the push's sync has failed.
    async notify() {
      const started = Date.now();

      if (!(await commitAll())) return;

      // Blot commits too (a draft's preview, say), so the customer pulls
      // what it wrote before pushing, as git would insist
      const pulled = await local.try(["pull", "--rebase", "--quiet"]);

      // Whether a sync holds the lock as the push goes out, in which case
      // the push only leaves it a follow-up
      let handedOn = false;
      let pushed = pulled;
      if (pulled.code === 0) {
        handedOn = (await folderLock.inspect(blog.id)).held;
        pushed = await local.tryPush();
      }

      if (pushed.code !== 0) {
        // Disconnected: the repository is gone, so the pull or push is
        // refused, which is all the client does. Any other refusal fails.
        const gone =
          !(await repo.exists(blog.id)) ||
          /\b404\b|not found/i.test(pushed.stderr);
        if (!gone)
          throw new Error("Git contract: the push failed\n" + pushed.stderr);
        return;
      }

      await until(async () => {
        if (handedOn && (await client.exists(dirtyKey(blog.id)))) return true;
        if (lastFailure >= started) {
          if ((await folderLock.inspect(blog.id)).held) return false;
          return !(await client.exists(dirtyKey(blog.id)));
        }
        return applied();
      }, "the push was not applied");
    },

    // A push whose sync failed leaves the follow-up it armed before the push
    // was accepted (routes.js), due 15 seconds later. Nothing polls alarms in
    // a spec but the client's test-only syncs-finished route, which starts a
    // poll while the follow-up waits: asked until the follow-up has run and
    // applied master. Its answer isn't used, since it also waits for the
    // build queue, which the contract builds itself (settle).
    async retry() {
      const url =
        "http://127.0.0.1:" +
        server.address().port +
        "/clients/git/syncs-finished/" +
        blog.id;
      await until(async () => {
        await new Promise((resolve, reject) =>
          http
            .get(url, (res) => res.resume().on("end", resolve))
            .on("error", reject)
        );
        return (await followUps.when(blog.id)) === null && (await applied());
      }, "the follow-up did not apply the push");
    },

    async disconnect() {
      await disconnect(blog.id);
    },

    // Before the blog is removed, whose own disconnect would otherwise run
    // with the store already gone
    async cleanup() {
      try {
        if (blog) {
          const current = await Blog.get({ id: blog.id });
          if (current && current.client === "git") await disconnect(blog.id);
          await followUps.cancel(blog.id);
          await client.del(dirtyKey(blog.id));
          await upkeep.idle(blog.id);
        }
      } finally {
        cached.exports = realServedSync;
        removal._reset();
        context._setObjectStore(null);
        await context._close();
        Object.assign(config.git_store, savedStoreConfig);
        if (server) {
          server.closeAllConnections();
          await new Promise((resolve) => server.close(resolve));
        }
        await fs.remove(root);
        blog = null;
        server = null;
        local = null;
      }
    },

    // The client's own files: none. The repository's .git directory is in
    // the shared system files, and is never in a commit.
    ignored: [],

    pending: {
      // The blog's folder is the whole repository: there is nothing outside
      // it on the remote for the client to see
      outside:
        "a Git repository is the blog's folder, so nothing is outside it",
      // A push is one pack of objects, applied by diffing two commits:
      // there are no pages of changes
      pages: "Git has no pages of changes: a push is applied whole",
      // With the applied commit lost (the record gone, or rewritten away
      // by a force push) served/sync.js diffs from the empty tree: every
      // file is written, but a file removed meanwhile stays on disk and
      // published until a resync. TODO: "Remove files a Git push deleted
      // when the applied commit is lost".
      "cursor-reset":
        "with the applied commit lost, a file removed meanwhile stays published (TODO: Remove files a Git push deleted when the applied commit is lost)",
      // served/materialize.js applies a push's moves and removals, then
      // writes its files 8 at a time, and rejects part way when one can't be
      // read: the folder is left half applied, with files written but not
      // built and removed files' entries still published, until the
      // follow-up applies the push again. A file that can never be read
      // blocks every later push, since each diffs from the same applied
      // commit, and the customer sees nothing wrong. TODO: "Stop one
      // unreadable file blocking a whole Git push".
      failure:
        "an error reading one file leaves the push half applied and blocks later pushes (TODO: Stop one unreadable file blocking a whole Git push)",
      // The sync writes every path in the push into the folder and builds
      // it, system files included: the other clients skip them
      // (shouldIgnoreFile). TODO: "Stop system files pushed with Git
      // reaching the blog folder".
      ignored:
        "system files pushed with Git reach the blog folder and are built (TODO: Stop system files pushed with Git reaching the blog folder)",
    },
  };
};
