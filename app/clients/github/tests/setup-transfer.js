describe("github setup: what to copy and the transfer", function () {
  const api = require("../api");
  const database = require("../database");
  const hashes = require("../util/hashes");
  const decide = require("../setup/direction");
  const transfer = require("../setup/transfer");

  global.test.blog();

  let repoId;

  beforeEach(async function () {
    spyOn(console, "log");
    repoId = 1e6 + Math.floor(Math.random() * 1e9);
    spyOn(api, "installationToken").and.returnValue(Promise.resolve("t"));
    await database.set(this.blog.id, {
      installation_id: 1,
      owner: "o",
      repo: "r",
      repo_id: repoId,
      branch: "main",
      path: "site",
      preparing: Date.now(),
    });
  });

  afterEach(async function () {
    await database.drop(this.blog.id);
    await hashes.drop(this.blog.id);
  });

  // The repository's tip, and what its folder "site" holds
  function repository(entries) {
    spyOn(api, "getBranch").and.callFake(async () => {
      if (!entries) {
        throw Object.assign(new Error("empty"), { code: "GITHUB_NOT_FOUND" });
      }
      return { name: "main", sha: "tip", tree_sha: "root" };
    });
    spyOn(api, "getTree").and.callFake(async (token, o, r, sha) => ({
      sha,
      truncated: false,
      tree:
        sha === "root"
          ? [{ path: "site", type: "tree", sha: "folder" }]
          : entries || [],
    }));
  }

  describe("decide", function () {
    it("copies nothing when neither side has files", async function () {
      repository(null);
      expect(await decide(this.blog.id)).toBe("none");
    });

    it("ignores the files every client ignores", async function () {
      repository(null);
      await global.test.folder.writeFiles(this.blog.id, {
        "/.DS_Store": "x",
      });
      expect(await decide(this.blog.id)).toBe("none");
    });

    it("uploads when only Blot's folder has files", async function () {
      repository([]);
      await global.test.folder.writeFiles(this.blog.id, { "/a.txt": "a" });
      expect(await decide(this.blog.id)).toBe("blot");
    });

    it("downloads when only the repository's folder has files", async function () {
      repository([{ path: "a.txt", type: "blob", sha: "1" }]);
      expect(await decide(this.blog.id)).toBe("github");
    });

    it("asks when both have files", async function () {
      repository([{ path: "a.txt", type: "blob", sha: "1" }]);
      await global.test.folder.writeFiles(this.blog.id, { "/a.txt": "a" });
      expect(await decide(this.blog.id)).toBe("ask");
    });

    it("takes a folder that isn't in the repository for empty", async function () {
      spyOn(api, "getBranch").and.returnValue(
        Promise.resolve({ name: "main", sha: "tip", tree_sha: "root" })
      );
      spyOn(api, "getTree").and.returnValue(
        Promise.resolve({ sha: "root", truncated: false, tree: [] })
      );
      expect(await decide(this.blog.id)).toBe("none");
    });
  });

  describe("transfer", function () {
    beforeEach(function () {
      spyOn(transfer.steps, "pull").and.returnValue(Promise.resolve({}));
      spyOn(transfer.steps, "sync").and.returnValue(Promise.resolve());
    });

    it("pulls everything from GitHub", async function () {
      await transfer(this.blog.id, "github");

      const [blogID, options] = transfer.steps.pull.calls.mostRecent().args;
      expect(blogID).toBe(this.blog.id);
      expect(options.full).toBe(true);
      expect(options.setup).toBe(true);
      expect(typeof options.queue).toBe("function");

      const record = await database.get(this.blog.id);
      expect(record.preparing).toBe(0);
      expect(record.error).toBe("");
    });

    it("replaces the repository's folder with Blot's files in one commit", async function () {
      await global.test.folder.writeFiles(this.blog.id, {
        "/a.txt": "a",
        "/b/c.txt": "c",
        "/.DS_Store": "ignored",
      });
      spyOn(transfer.steps, "commit").and.returnValue(
        Promise.resolve({ sha: "new" })
      );

      await transfer(this.blog.id, "blot");

      expect(transfer.steps.commit).toHaveBeenCalledTimes(1);
      const [blogID, changes, options] =
        transfer.steps.commit.calls.mostRecent().args;
      expect(blogID).toBe(this.blog.id);
      expect(changes.map((change) => change.path).sort()).toEqual([
        "/a.txt",
        "/b/c.txt",
      ]);
      expect(options.replace).toBe(true);
      expect(options.message).toBe("Add files from Blot");
      expect(typeof options.progress).toBe("function");
      expect((await changes[0].read()).toString()).toBe("a");

      // Then a full pull records the tip
      expect(transfer.steps.pull.calls.mostRecent().args[1].full).toBe(true);
      expect((await database.get(this.blog.id)).preparing).toBe(0);
    });

    it("builds the drafts again after the pull removed their previews", async function () {
      const buildQueue = require("../../../sync/buildQueue");
      await global.test.folder.writeFiles(this.blog.id, {
        "/a.txt": "a",
        "/[draft] b.txt": "Title: B\n\nb",
        "/[preview] b.txt.html": "<!-- preview -->",
        "/drafts/c.txt": "Title: C\n\nc",
        "/drafts/c.txt.preview.html": "<!-- preview -->",
      });
      spyOn(transfer.steps, "commit").and.returnValue(
        Promise.resolve({ sha: "new" })
      );

      const order = [];
      transfer.steps.pull.and.callFake(async (blogID, options) => {
        // As a pull does for a preview GitHub doesn't have
        await options.queue("/drafts/c.txt.preview.html");
        order.push("pull");
        return {};
      });
      const add = buildQueue.add;
      spyOn(buildQueue, "add").and.callFake(async (blogID, paths) => {
        order.push(...paths);
        return add.call(buildQueue, blogID, paths);
      });

      await transfer(this.blog.id, "blot");

      // Previews stay out of the commit, drafts go in
      const changes = transfer.steps.commit.calls.mostRecent().args[1];
      expect(changes.map((change) => change.path).sort()).toEqual([
        "/[draft] b.txt",
        "/a.txt",
        "/drafts/c.txt",
      ]);

      const afterPull = order.slice(order.indexOf("pull") + 1);
      expect(afterPull.sort()).toEqual(["/[draft] b.txt", "/drafts/c.txt"]);
    });

    it("stops before changing anything when a file is too large for GitHub", async function () {
      const storage = require("../../../storage/folder");
      await global.test.folder.writeFiles(this.blog.id, {
        "/a.txt": "a",
        "/video.mov": "big",
      });
      const stat = storage.stat;
      spyOn(storage, "stat").and.callFake(async function (blogID, path, o) {
        const result = await stat.call(storage, blogID, path, o);
        if (path === "/video.mov") result.size = 101 * 1024 * 1024;
        return result;
      });
      spyOn(transfer.steps, "commit");

      await transfer(this.blog.id, "blot");

      expect(transfer.steps.commit).not.toHaveBeenCalled();
      expect(transfer.steps.pull).not.toHaveBeenCalled();
      expect(await storage.exists(this.blog.id, "/video.mov")).toBe(true);
      expect((await database.get(this.blog.id)).error).toBe("SETUP_FAILED");
    });

    it("records the tip and nothing else when both sides are empty", async function () {
      repository([]);

      await transfer(this.blog.id, "none");

      expect(transfer.steps.pull).not.toHaveBeenCalled();
      const record = await database.get(this.blog.id);
      expect(record.last_commit_sha).toBe("tip");
      expect(record.preparing).toBe(0);
    });

    it("syncs once more after it finishes, for a push while it ran", async function () {
      transfer.steps.pull.and.callFake(async () => {
        // Still in setup while the copy runs, so a push isn't synced yet
        expect(transfer.steps.sync).not.toHaveBeenCalled();
        return {};
      });

      await transfer(this.blog.id, "github");

      expect(transfer.steps.sync).toHaveBeenCalledTimes(1);
      expect(transfer.steps.sync).toHaveBeenCalledWith(this.blog.id);
      expect((await database.get(this.blog.id)).preparing).toBe(0);
    });

    it("doesn't sync after it fails", async function () {
      transfer.steps.pull.and.callFake(async function () {
        throw new Error("boom");
      });

      await transfer(this.blog.id, "github");

      expect(transfer.steps.sync).not.toHaveBeenCalled();
    });

    it("saves SETUP_FAILED when it fails", async function () {
      // Rejected only when called, not unhandled while the transfer starts
      transfer.steps.pull.and.callFake(async function () {
        throw new Error("boom");
      });

      await transfer(this.blog.id, "github");

      const record = await database.get(this.blog.id);
      expect(record.error).toBe("SETUP_FAILED");
      expect(record.preparing).toBe(0);
    });

    it("saves SETUP_FAILED when the repository can't be read", async function () {
      transfer.steps.pull.and.callFake(async (blogID) => {
        await database.set(blogID, { error: "SOURCE_MISSING" });
        return {};
      });

      await transfer(this.blog.id, "github");

      expect((await database.get(this.blog.id)).error).toBe("SETUP_FAILED");
    });

    it("leaves a disconnected site alone", async function () {
      transfer.steps.pull.and.callFake(async (blogID) => {
        await database.drop(blogID);
        throw new Error("lock seized");
      });

      await transfer(this.blog.id, "github");

      expect(await database.get(this.blog.id)).toBe(null);
      expect(transfer.steps.sync).not.toHaveBeenCalled();
    });
  });
});
