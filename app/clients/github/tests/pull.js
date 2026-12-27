describe("github pull", function () {
  const nock = require("nock");
  const storage = require("../../../storage/folder");
  const database = require("../database");
  const api = require("../api");
  const request = require("../api/request");
  const pull = require("../sync/pull");
  const hashes = require("../util/hashes");
  const blobSha = require("../util/blobSha");

  global.test.blog();

  const API = "https://api.github.com";
  const MAX = 100 * 1024 * 1024;

  let repoId, originalDelays, statuses, queue, queued, savedAtQueue;

  beforeEach(async function () {
    repoId = 1e6 + Math.floor(Math.random() * 1e9);
    originalDelays = request.settings.delays;
    request.settings.delays = [1, 1, 1];
    nock.disableNetConnect();
    spyOn(console, "log");
    spyOn(api, "installationToken").and.returnValue(Promise.resolve("token"));

    statuses = [];
    queued = [];
    savedAtQueue = [];
    queue = jasmine.createSpy("queue").and.callFake(async (path) => {
      queued.push(path);
      savedAtQueue.push((await database.get(this.blog.id)).last_commit_sha);
    });
  });

  afterEach(async function () {
    request.settings.delays = originalDelays;
    nock.cleanAll();
    nock.enableNetConnect();
    await database.drop(this.blog.id);
    await hashes.drop(this.blog.id);
  });

  async function connect(extra) {
    await database.claim(this.blog.id, repoId, (extra && extra.path) || "");
    await database.set(
      this.blog.id,
      Object.assign(
        {
          installation_id: 7,
          owner: "o",
          repo: "r",
          repo_id: repoId,
          branch: "main",
        },
        extra
      )
    );
  }

  function run(options) {
    return pull(
      this.blog.id,
      Object.assign(
        { status: (message) => statuses.push(message), queue },
        options
      )
    );
  }

  // The branch's tip, with its root tree
  function tip(sha, treeSha) {
    return nock(API)
      .get("/repos/o/r/branches/main")
      .reply(200, {
        name: "main",
        commit: { sha, commit: { tree: { sha: treeSha } } },
      });
  }

  function listing(treeSha, entries, truncated) {
    return nock(API)
      .get("/repos/o/r/git/trees/" + treeSha)
      .query({ recursive: 1 })
      .reply(200, { sha: treeSha, truncated: !!truncated, tree: entries });
  }

  function level(treeSha, entries) {
    return nock(API)
      .get("/repos/o/r/git/trees/" + treeSha)
      .reply(200, { sha: treeSha, truncated: false, tree: entries });
  }

  function file(path, text, extra) {
    return Object.assign(
      {
        path,
        mode: "100644",
        type: "blob",
        sha: blobSha(text),
        size: Buffer.byteLength(text),
      },
      extra
    );
  }

  function blob(text) {
    return nock(API)
      .get("/repos/o/r/git/blobs/" + blobSha(text))
      .reply(200, Buffer.from(text), {
        "Content-Type": "application/vnd.github.raw",
      });
  }

  function compare(base, head, files) {
    return nock(API)
      .get("/repos/o/r/compare/" + base + "..." + head)
      .query(true)
      .reply(200, { status: "ahead", ahead_by: 1, total_commits: 1, files });
  }

  async function text(path) {
    return (await storage.read(this.blog.id, path)).toString();
  }

  describe("a full comparison", function () {
    it("downloads what is missing or different and removes the rest", async function () {
      await connect.call(this);
      await storage.write(this.blog.id, "/changed.md", "old");
      await storage.write(this.blog.id, "/gone.md", "bye");
      await storage.write(this.blog.id, "/same.md", "same");

      tip("c1", "t1");
      listing("t1", [
        file("changed.md", "new"),
        file("same.md", "same"),
        file("posts/new.md", "hello"),
        { path: "posts", mode: "040000", type: "tree", sha: "x" },
      ]);
      blob("new");
      blob("hello");

      const summary = await run.call(this);

      expect(summary.downloaded).toBe(2);
      expect(summary.removed).toBe(1);
      expect(summary.failed).toBe(0);
      expect(await text.call(this, "/changed.md")).toBe("new");
      expect(await text.call(this, "/posts/new.md")).toBe("hello");
      expect(await storage.exists(this.blog.id, "/gone.md")).toBe(false);
      expect(queued.sort()).toEqual(
        ["/changed.md", "/gone.md", "/posts/new.md"].sort()
      );
      expect(statuses).toContain("Downloading /changed.md");
      expect(statuses).toContain("Removing /gone.md");
      expect(statuses).not.toContain("Downloading /same.md");
    });

    it("removes the directories its removals leave empty", async function () {
      await connect.call(this);
      await storage.write(this.blog.id, "/Templates/old/a/b.html", "b");
      await storage.write(this.blog.id, "/Templates/old/c.html", "c");
      await storage.write(this.blog.id, "/Templates/new/c.html", "c");

      tip("c1", "t1");
      listing("t1", [file("Templates/new/c.html", "c")]);

      const summary = await run.call(this);

      expect(summary.removed).toBe(2);
      expect(await storage.exists(this.blog.id, "/Templates/old")).toBe(false);
      expect(await storage.exists(this.blog.id, "/Templates/new/c.html")).toBe(
        true
      );
    });

    it("keeps a file whose name GitHub has in decomposed Unicode", async function () {
      await connect.call(this);
      const name = "cafe\u0301.md";
      tip("c1", "t1");
      listing("t1", [file(name, "hi")]);
      blob("hi");
      await run.call(this);

      tip("c1", "t1");
      listing("t1", [file(name, "hi")]);
      const summary = await run.call(this, { full: true });

      expect(summary.removed).toBe(0);
      expect(await text.call(this, "/" + name.normalize())).toBe("hi");
    });

    it("replaces a folder with a file of the same name", async function () {
      await connect.call(this);
      await storage.write(this.blog.id, "/a/old.md", "old");

      tip("c1", "t1");
      listing("t1", [file("a", "now a file")]);
      blob("now a file");

      const summary = await run.call(this);

      expect(summary.failed).toBe(0);
      expect(await text.call(this, "/a")).toBe("now a file");
      expect(queued.sort()).toEqual(["/a", "/a/old.md"]);
    });

    it("queues a path before its file is written", async function () {
      await connect.call(this);
      const blogID = this.blog.id;
      const existedAtQueue = [];
      queue.and.callFake(async function (path) {
        queued.push(path);
        existedAtQueue.push(await storage.exists(blogID, path));
      });

      tip("c1", "t1");
      listing("t1", [file("a.md", "a")]);
      blob("a");

      await run.call(this);

      expect(queued).toEqual(["/a.md"]);
      expect(existedAtQueue).toEqual([false]);
    });

    it("saves the commit only after every path is queued", async function () {
      await connect.call(this);
      tip("c1", "t1");
      listing("t1", [file("a.md", "a"), file("b.md", "b")]);
      blob("a");
      blob("b");

      await run.call(this);

      expect(queued.length).toBe(2);
      expect(savedAtQueue).toEqual(["", ""]);

      const record = await database.get(this.blog.id);
      expect(record.last_commit_sha).toBe("c1");
      expect(record.last_sync).toBeGreaterThan(0);
      expect(record.error).toBe("");
    });

    it("tells the build queue how many paths to expect", async function () {
      await connect.call(this);
      tip("c1", "t1");
      listing("t1", [file("a.md", "a"), file("b.md", "b")]);
      blob("a");
      blob("b");
      const expect_ = jasmine.createSpy("expect");

      await run.call(this, { expect: expect_ });

      expect(expect_.calls.allArgs()).toEqual([[2]]);
    });

    it("does not download files whose bytes are unchanged", async function () {
      await connect.call(this);
      await storage.write(this.blog.id, "/same.md", "same");
      tip("c1", "t1");
      listing("t1", [file("same.md", "same")]);

      const summary = await run.call(this);

      expect(summary.downloaded).toBe(0);
      expect(queued).toEqual([]);
      expect(nock.isDone()).toBe(true);

      // What it worked out is remembered for the next walk
      const stat = await storage.stat(this.blog.id, "/same.md", {
        sha1: true,
      });
      const known = await hashes.load(this.blog.id);
      expect(blobSha("same").startsWith(known.get(stat.sha1))).toBe(true);
    });

    it("writes a placeholder for a file over 100 MB", async function () {
      await connect.call(this);
      tip("c1", "t1");
      listing("t1", [
        file("big.mov", "x", { sha: "f".repeat(40), size: MAX + 1 }),
      ]);

      const summary = await run.call(this);

      expect(summary.failed).toBe(0);
      expect(await storage.isPlaceholder(this.blog.id, "/big.mov")).toBe(true);
      expect(statuses).toContain("Skipping /big.mov (too large)");
      expect(queued).toEqual(["/big.mov"]);

      // Left alone the next time
      queued.length = 0;
      tip("c1", "t1");
      listing("t1", [
        file("big.mov", "x", { sha: "f".repeat(40), size: MAX + 1 }),
      ]);
      await run.call(this, { full: true });
      expect(queued).toEqual([]);
    });

    it("skips symbolic links and submodules", async function () {
      await connect.call(this);
      tip("c1", "t1");
      listing("t1", [
        file("a.md", "a"),
        file("link", "a.md", { mode: "120000" }),
        { path: "vendor", mode: "160000", type: "commit", sha: "d".repeat(40) },
      ]);
      blob("a");

      const summary = await run.call(this);

      expect(summary.downloaded).toBe(1);
      expect(summary.skipped).toBe(2);
      expect(statuses).toContain("Skipping /link (not supported)");
      expect(statuses).toContain("Skipping /vendor (not supported)");
      expect(await storage.exists(this.blog.id, "/link")).toBe(false);
    });

    it("leaves ignored files alone on both sides", async function () {
      await connect.call(this);
      await storage.write(this.blog.id, "/.DS_Store", "local");
      tip("c1", "t1");
      listing("t1", [file("a.md", "a"), file("b.md~", "b")]);
      blob("a");

      const summary = await run.call(this);

      expect(summary.downloaded).toBe(1);
      expect(summary.removed).toBe(0);
      expect(await storage.exists(this.blog.id, "/.DS_Store")).toBe(true);
      expect(await storage.exists(this.blog.id, "/b.md~")).toBe(false);
    });

    it("lists a truncated tree a directory at a time", async function () {
      await connect.call(this, { path: "docs" });
      tip("c1", "t1");
      level("t1", [{ path: "docs", mode: "040000", type: "tree", sha: "t2" }]);
      listing("t2", [], true);
      level("t2", [
        file("a.md", "a"),
        { path: "sub", mode: "040000", type: "tree", sha: "t3" },
      ]);
      level("t3", [file("b.md", "b")]);
      blob("a");
      blob("b");

      await run.call(this);

      expect(await text.call(this, "/a.md")).toBe("a");
      expect(await text.call(this, "/sub/b.md")).toBe("b");
    });

    it("reads a folder inside the repository", async function () {
      await connect.call(this, { path: "docs/blog" });
      await storage.write(this.blog.id, "/old.md", "old");
      tip("c1", "t1");
      level("t1", [
        file("README.md", "readme"),
        { path: "docs", mode: "040000", type: "tree", sha: "t2" },
      ]);
      level("t2", [{ path: "blog", mode: "040000", type: "tree", sha: "t3" }]);
      listing("t3", [file("post.md", "post")]);
      blob("post");

      await run.call(this);

      expect(await text.call(this, "/post.md")).toBe("post");
      expect(await storage.exists(this.blog.id, "/README.md")).toBe(false);
      expect(await storage.exists(this.blog.id, "/old.md")).toBe(false);
    });
  });

  describe("an incremental pull", function () {
    it("applies the files the commits changed", async function () {
      await connect.call(this, { last_commit_sha: "c1" });
      await storage.write(this.blog.id, "/modified.md", "old");
      await storage.write(this.blog.id, "/removed.md", "bye");
      await storage.write(this.blog.id, "/untouched.md", "keep");

      tip("c2", "t2");
      compare("c1", "c2", [
        { filename: "added.md", status: "added" },
        { filename: "modified.md", status: "modified" },
        { filename: "removed.md", status: "removed" },
      ]);
      listing("t2", [
        file("added.md", "added"),
        file("modified.md", "new"),
        file("untouched.md", "something else entirely"),
      ]);
      blob("added");
      blob("new");

      const summary = await run.call(this);

      expect(summary.downloaded).toBe(2);
      expect(summary.removed).toBe(1);
      expect(await text.call(this, "/modified.md")).toBe("new");
      expect(await text.call(this, "/untouched.md")).toBe("keep");
      expect(await storage.exists(this.blog.id, "/removed.md")).toBe(false);
      expect(queued.sort()).toEqual(
        ["/added.md", "/modified.md", "/removed.md"].sort()
      );
      expect((await database.get(this.blog.id)).last_commit_sha).toBe("c2");
    });

    it("does nothing when the tip is the commit already synced", async function () {
      await connect.call(this, { last_commit_sha: "c1" });
      tip("c1", "t1");

      const summary = await run.call(this);

      expect(summary.downloaded).toBe(0);
      expect(queued).toEqual([]);
      expect(nock.isDone()).toBe(true);
    });

    it("keeps to the site's folder, following renames across its edge", async function () {
      await connect.call(this, { path: "docs", last_commit_sha: "c1" });
      await storage.write(this.blog.id, "/leaving.md", "leaving");
      await storage.write(this.blog.id, "/moved-old.md", "moved");

      tip("c2", "t2");
      compare("c1", "c2", [
        { filename: "README.md", status: "modified" },
        {
          filename: "docs/arriving.md",
          status: "renamed",
          previous_filename: "elsewhere/arriving.md",
        },
        {
          filename: "elsewhere/leaving.md",
          status: "renamed",
          previous_filename: "docs/leaving.md",
        },
        {
          filename: "docs/moved-new.md",
          status: "renamed",
          previous_filename: "docs/moved-old.md",
        },
      ]);
      level("t2", [
        file("README.md", "readme"),
        { path: "docs", mode: "040000", type: "tree", sha: "t3" },
      ]);
      listing("t3", [
        file("arriving.md", "arriving"),
        file("moved-new.md", "moved"),
      ]);
      blob("arriving");
      blob("moved");

      await run.call(this);

      expect(await text.call(this, "/arriving.md")).toBe("arriving");
      expect(await text.call(this, "/moved-new.md")).toBe("moved");
      expect(await storage.exists(this.blog.id, "/leaving.md")).toBe(false);
      expect(await storage.exists(this.blog.id, "/moved-old.md")).toBe(false);
      expect(await storage.exists(this.blog.id, "/README.md")).toBe(false);
    });

    it("compares every file when GitHub no longer has the old commit", async function () {
      await connect.call(this, { last_commit_sha: "gone" });
      await storage.write(this.blog.id, "/stale.md", "stale");

      tip("c2", "t2");
      nock(API)
        .get("/repos/o/r/compare/gone...c2")
        .query(true)
        .reply(404, { message: "Not Found" });
      listing("t2", [file("a.md", "a")]);
      blob("a");

      const summary = await run.call(this);

      expect(summary.downloaded).toBe(1);
      expect(await storage.exists(this.blog.id, "/stale.md")).toBe(false);
      expect((await database.get(this.blog.id)).last_commit_sha).toBe("c2");
    });

    it("compares every file after a force push", async function () {
      await connect.call(this, { last_commit_sha: "c1" });
      await storage.write(this.blog.id, "/stale.md", "stale");

      tip("c2", "t2");
      nock(API)
        .get("/repos/o/r/compare/c1...c2")
        .query(true)
        .reply(200, { status: "diverged", files: [] });
      listing("t2", [file("a.md", "a")]);
      blob("a");

      await run.call(this);

      expect(await storage.exists(this.blog.id, "/stale.md")).toBe(false);
      expect(await text.call(this, "/a.md")).toBe("a");
    });

    it("compares every file when GitHub cut the file list off", async function () {
      await connect.call(this, { last_commit_sha: "c1" });
      await storage.write(this.blog.id, "/stale.md", "stale");

      tip("c2", "t2");
      const files = [];
      for (let i = 0; i < 300; i++) {
        files.push({ filename: "f" + i + ".md", status: "added" });
      }
      nock(API)
        .get("/repos/o/r/compare/c1...c2")
        .query(true)
        .reply(200, { status: "ahead", files });
      listing("t2", [file("a.md", "a")]);
      blob("a");

      await run.call(this);

      expect(await storage.exists(this.blog.id, "/stale.md")).toBe(false);
    });

    it("compares every file when asked to", async function () {
      await connect.call(this, { last_commit_sha: "c1" });
      await storage.write(this.blog.id, "/stale.md", "stale");

      tip("c1", "t1");
      listing("t1", [file("a.md", "a")]);
      blob("a");

      await run.call(this, { full: true });

      expect(await storage.exists(this.blog.id, "/stale.md")).toBe(false);
    });
  });

  describe("when something goes wrong", function () {
    it("refuses a site with no repository", async function () {
      let error;
      try {
        await run.call(this);
      } catch (err) {
        error = err;
      }
      expect(error.code).toBe("GITHUB_NOT_CONNECTED");
    });

    it("treats an empty repository as having no files", async function () {
      await connect.call(this);
      await storage.write(this.blog.id, "/a.md", "a");

      nock(API).get("/repos/o/r/branches/main").reply(404, {});
      nock(API)
        .get("/repos/o/r/git/ref/heads/main")
        .reply(409, { message: "Git Repository is empty." });

      const summary = await run.call(this);

      expect(summary.removed).toBe(1);
      expect((await database.get(this.blog.id)).error).toBe("");
    });

    it("leaves the folder alone when the branch is gone", async function () {
      await connect.call(this, { last_commit_sha: "c1" });
      await storage.write(this.blog.id, "/a.md", "a");

      nock(API).get("/repos/o/r/branches/main").reply(404, {});
      nock(API).get("/repos/o/r/git/ref/heads/main").reply(404, {});

      const summary = await run.call(this);

      expect(summary.removed).toBe(0);
      expect(queued).toEqual([]);
      expect(await storage.exists(this.blog.id, "/a.md")).toBe(true);

      const record = await database.get(this.blog.id);
      expect(record.error).toBe("SOURCE_MISSING");
      expect(record.error_since).toBeGreaterThan(0);
      expect(record.last_commit_sha).toBe("c1");
    });

    it("leaves the folder alone when the folder is gone from the repository", async function () {
      await connect.call(this, { path: "docs" });
      await storage.write(this.blog.id, "/a.md", "a");

      tip("c1", "t1");
      level("t1", [file("README.md", "readme")]);

      await run.call(this);

      expect(await storage.exists(this.blog.id, "/a.md")).toBe(true);
      expect((await database.get(this.blog.id)).error).toBe("SOURCE_MISSING");
    });

    it("takes a missing folder for empty when Blot's folder has no files", async function () {
      await connect.call(this, { path: "docs", error: "SOURCE_MISSING" });
      await storage.write(this.blog.id, "/.DS_Store", "x");

      tip("c1", "t1");
      level("t1", [file("README.md", "readme")]);

      const summary = await run.call(this);

      expect(summary.removed).toBe(0);
      const record = await database.get(this.blog.id);
      expect(record.error).toBe("");
      expect(record.last_commit_sha).toBe("c1");
    });

    it("refuses while setup's first copy hasn't finished", async function () {
      await connect.call(this, { preparing: Date.now() });
      await storage.write(this.blog.id, "/a.md", "a");

      let error;
      try {
        await run.call(this);
      } catch (err) {
        error = err;
      }

      expect(error.code).toBe("GITHUB_SETUP_INCOMPLETE");
      expect(await storage.exists(this.blog.id, "/a.md")).toBe(true);
    });

    it("refuses after setup failed", async function () {
      await connect.call(this, { error: "SETUP_FAILED" });
      await storage.write(this.blog.id, "/a.md", "a");

      let error;
      try {
        await run.call(this);
      } catch (err) {
        error = err;
      }

      expect(error.code).toBe("GITHUB_SETUP_INCOMPLETE");
      expect(await storage.exists(this.blog.id, "/a.md")).toBe(true);
      expect((await database.get(this.blog.id)).error).toBe("SETUP_FAILED");
    });

    it("runs for setup's own copy", async function () {
      await connect.call(this, { preparing: Date.now() });
      tip("c1", "t1");
      listing("t1", []);

      await run.call(this, { full: true, setup: true });

      expect((await database.get(this.blog.id)).last_commit_sha).toBe("c1");
    });

    it("keeps the time a problem began", async function () {
      await connect.call(this, { error: "SOURCE_MISSING", error_since: 1234 });
      nock(API).get("/repos/o/r/branches/main").reply(404, {});
      nock(API).get("/repos/o/r/git/ref/heads/main").reply(404, {});

      await run.call(this);

      expect((await database.get(this.blog.id)).error_since).toBe(1234);
    });

    it("asks for the person to sign in again when access is revoked", async function () {
      await connect.call(this);
      await storage.write(this.blog.id, "/a.md", "a");
      nock(API).get("/repos/o/r/branches/main").reply(403, { message: "no" });

      await run.call(this);

      expect(await storage.exists(this.blog.id, "/a.md")).toBe(true);
      expect((await database.get(this.blog.id)).error).toBe("REAUTH_REQUIRED");
    });

    it("counts a file that fails and goes on", async function () {
      await connect.call(this);
      tip("c1", "t1");
      listing("t1", [file("bad.md", "bad"), file("good.md", "good")]);
      nock(API)
        .get("/repos/o/r/git/blobs/" + blobSha("bad"))
        .reply(404, { message: "Not Found" });
      blob("good");

      const summary = await run.call(this);

      expect(summary.failed).toBe(1);
      expect(summary.firstError).toBeDefined();
      expect(summary.downloaded).toBe(1);
      expect(statuses).toContain("Couldn't download /bad.md");
      expect(queued).toEqual(["/good.md"]);

      // No commit saved: the next pull compares every file again
      const record = await database.get(this.blog.id);
      expect(record.last_commit_sha).toBe("");
    });

    it("does not save the commit when Redis can't take a queue write", async function () {
      class ClientOfflineError extends Error {}

      await connect.call(this);
      tip("c1", "t1");
      listing("t1", [file("a.md", "a")]);
      blob("a");
      queue.and.callFake(async function () {
        throw new ClientOfflineError("offline");
      });

      let error;
      try {
        await run.call(this);
      } catch (err) {
        error = err;
      }

      expect(error instanceof ClientOfflineError).toBe(true);
      expect((await database.get(this.blog.id)).last_commit_sha).toBe("");
    });

    it("stops when its signal aborts", async function () {
      await connect.call(this);
      const controller = new AbortController();
      controller.abort();

      let error;
      try {
        await run.call(this, { signal: controller.signal });
      } catch (err) {
        error = err;
      }

      expect(error).toBeDefined();
      expect(queued).toEqual([]);
    });
  });
});
