describe("github client's writes", function () {
  const crypto = require("crypto");
  const fs = require("fs-extra");
  const os = require("os");
  const nock = require("nock");
  const { join } = require("path");
  const config = require("config");
  const request = require("clients/github/api/request");
  const tokens = require("clients/github/api/tokens");
  const database = require("clients/github/database");
  const hashes = require("clients/github/util/hashes");
  const blobSha = require("clients/github/util/blobSha");
  const commitChanges = require("clients/github/commit");
  const write = require("clients/github/write");
  const remove = require("clients/github/remove");
  const writeMany = require("clients/github/writeMany");
  const storage = require("storage/folder");

  const API = "https://api.github.com";
  const REPO = "/repos/octocat/blog";

  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  global.test.blog();

  let originalConfig, originalSettings, repoId, github, scratch, currentBlog;

  // A stand-in for one repository on GitHub: files by path, the branch's
  // tip, and the Git Database API over them. Trees are named by their files,
  // so equal trees have equal SHAs, as on GitHub.
  function fakeGithub(options = {}) {
    const state = {
      empty: !!options.empty,
      files: Object.assign({}, options.files),
      tip: "commit-0",
      commits: { "commit-0": { files: Object.assign({}, options.files) } },
      trees: {},
      blobs: {},
      created: [],
      requests: [],
      // Called before each ref update, to let another writer in
      beforeRefUpdate: null,
      refUpdates: 0,
    };

    function treeSha(files) {
      const sha = crypto
        .createHash("sha1")
        .update(
          JSON.stringify(
            Object.keys(files)
              .sort()
              .map((k) => [k, files[k]])
          )
        )
        .digest("hex");
      state.trees[sha] = files;
      return sha;
    }

    function subtree(rootSha, dir) {
      const files = state.trees[rootSha] || {};
      const out = {};
      for (const path in files) {
        if (path.startsWith(dir + "/"))
          out[path.slice(dir.length + 1)] = files[path];
      }
      return out;
    }

    // "dir:<root>:<path>" names a folder inside a tree
    function resolve(sha) {
      if (sha.startsWith("dir:")) {
        const [, root, dir] = sha.split(":");
        return subtree(root, dir);
      }
      return state.trees[sha];
    }

    function listing(sha, recursive) {
      const files = resolve(sha);
      const root = sha.startsWith("dir:") ? sha.split(":")[1] : sha;
      const entries = [];
      const seen = new Set();
      for (const path of Object.keys(files).sort()) {
        const parts = path.split("/");
        if (recursive || parts.length === 1) {
          entries.push({
            path,
            type: "blob",
            mode: "100644",
            sha: files[path],
          });
          if (recursive) {
            for (let i = 1; i < parts.length; i++) {
              const dir = parts.slice(0, i).join("/");
              if (!seen.has(dir)) {
                seen.add(dir);
                entries.push({
                  path: dir,
                  type: "tree",
                  mode: "040000",
                  sha: "x",
                });
              }
            }
          }
        } else if (!seen.has(parts[0])) {
          seen.add(parts[0]);
          const base = sha.startsWith("dir:") ? sha.split(":")[2] + "/" : "";
          entries.push({
            path: parts[0],
            type: "tree",
            mode: "040000",
            sha: "dir:" + root + ":" + base + parts[0],
          });
        }
      }
      return { sha, truncated: false, tree: entries };
    }

    state.tipTree = () => treeSha(state.commits[state.tip].files);
    state.tipTree();

    nock(API)
      .persist()
      .post("/app/installations/77/access_tokens")
      .reply(201, {
        token: "ghs_installation",
        expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      });

    const scope = nock(API).persist();

    scope.get(REPO + "/branches/main").reply(function () {
      state.requests.push("getBranch");
      if (state.empty) return [404, { message: "Branch not found" }];
      return [
        200,
        {
          name: "main",
          commit: {
            sha: state.tip,
            commit: { tree: { sha: state.tipTree() } },
          },
        },
      ];
    });

    scope.get(/\/repos\/octocat\/blog\/git\/trees\/.*/).reply(function (uri) {
      state.requests.push("getTree");
      const url = new URL(uri, API);
      const sha = decodeURIComponent(url.pathname.split("/").pop());
      return [200, listing(sha, url.searchParams.get("recursive") === "1")];
    });

    scope.post(REPO + "/git/blobs").reply(function (uri, body) {
      state.requests.push("createBlob");
      const bytes = Buffer.from(body.content, "base64");
      const sha = blobSha(bytes);
      state.blobs[sha] = bytes;
      state.created.push(sha);
      return [201, { sha }];
    });

    scope.post(REPO + "/git/trees").reply(function (uri, body) {
      state.requests.push("createTree");
      state.lastTree = body;
      const files = body.base_tree
        ? Object.assign({}, state.trees[body.base_tree])
        : {};
      for (const entry of body.tree) {
        if (entry.sha === null) {
          if (!(entry.path in files)) {
            return [422, { message: "GitRPC::BadObjectState" }];
          }
          delete files[entry.path];
        } else files[entry.path] = entry.sha;
      }
      return [201, { sha: treeSha(files), truncated: false, tree: [] }];
    });

    scope.post(REPO + "/git/commits").reply(function (uri, body) {
      state.requests.push("createCommit");
      state.lastCommit = body;
      const sha = "commit-" + (Object.keys(state.commits).length + 1);
      state.commits[sha] = { files: state.trees[body.tree], body };
      return [201, { sha, tree: { sha: body.tree }, parents: body.parents }];
    });

    scope.patch(REPO + "/git/refs/heads/main").reply(function (uri, body) {
      state.requests.push("updateRef");
      state.refUpdates++;
      if (state.failRef) return [403, { message: "Resource not accessible" }];
      if (state.beforeRefUpdate) state.beforeRefUpdate(state);
      const parent = state.commits[body.sha].body.parents[0];
      if (parent !== state.tip || body.force) {
        return [422, { message: "Update is not a fast forward" }];
      }
      state.tip = body.sha;
      return [200, { ref: "refs/heads/main", object: { sha: body.sha } }];
    });

    scope
      .put(/\/repos\/octocat\/blog\/contents\/.*/)
      .reply(function (uri, body) {
        state.requests.push("putContents");
        state.contentsBody = body;
        const path = decodeURIComponent(
          uri.slice((REPO + "/contents/").length)
        );
        const bytes = Buffer.from(body.content, "base64");
        state.blobs[blobSha(bytes)] = bytes;
        state.empty = false;
        state.commits["commit-first"] = {
          files: { [path]: blobSha(bytes) },
          body: { parents: [] },
        };
        state.tip = "commit-first";
        return [
          201,
          {
            content: { sha: blobSha(bytes) },
            commit: { sha: "commit-first", tree: { sha: state.tipTree() } },
          },
        ];
      });

    // Another writer lands a commit adding a file
    state.pushFile = function (path, contents) {
      const sha = blobSha(Buffer.from(contents));
      state.blobs[sha] = Buffer.from(contents);
      const files = Object.assign({}, state.commits[state.tip].files, {
        [path]: sha,
      });
      const next = "commit-other-" + Object.keys(state.commits).length;
      state.commits[next] = { files, body: { parents: [state.tip] } };
      state.tip = next;
    };

    state.committed = () => state.commits[state.tip].files;
    state.count = (name) => state.requests.filter((r) => r === name).length;
    return state;
  }

  async function connect(extra = {}) {
    await database.set(
      currentBlog,
      Object.assign(
        {
          installation_id: 77,
          owner: "octocat",
          repo: "blog",
          repo_id: repoId,
          branch: "main",
        },
        extra
      )
    );
  }

  const sha = (text) => blobSha(Buffer.from(text));

  async function rejection(promise) {
    try {
      await promise;
    } catch (err) {
      return err;
    }
    throw new Error("Expected a rejection");
  }

  beforeEach(async function () {
    currentBlog = this.blog.id;
    originalConfig = Object.assign({}, config.github);
    originalSettings = Object.assign({}, request.settings);
    Object.assign(config.github, {
      app_id: "12345",
      app_slug: "blot-spec",
      client_id: "Iv1.spec",
      client_secret: "client-secret",
      private_key: privateKey,
      webhook_secret: "webhook-secret",
    });
    request.settings.delays = [1, 1, 1];
    tokens._reset();
    nock.disableNetConnect();
    spyOn(console, "log");
    repoId = 1e6 + Math.floor(Math.random() * 1e9);
    scratch = join(os.tmpdir(), "github-writes-" + crypto.randomUUID());
    await fs.ensureDir(scratch);
    spyOn(storage, "write").and.callFake(async function () {});
    spyOn(storage, "remove").and.callFake(async function () {});
    spyOn(storage, "writeFrom").and.callFake(async function () {});
  });

  afterEach(async function () {
    Object.assign(config.github, originalConfig);
    Object.assign(request.settings, originalSettings);
    tokens._reset();
    nock.cleanAll();
    nock.enableNetConnect();
    await database.drop(this.blog.id);
    await hashes.drop(this.blog.id);
    await fs.remove(scratch);
  });

  describe("commitChanges", function () {
    it("commits one file on the tip, as the App", async function () {
      github = fakeGithub({ files: { "a.txt": sha("a") } });
      await connect();

      const result = await commitChanges(this.blog.id, [
        { path: "/b.txt", contents: "hello" },
      ]);

      expect(result.sha).toBe(github.tip);
      expect(github.committed()).toEqual({
        "a.txt": sha("a"),
        "b.txt": sha("hello"),
      });
      expect(github.lastCommit.message).toBe("Update /b.txt");
      expect(github.lastCommit.parents).toEqual(["commit-0"]);
      expect(github.lastCommit.author).toBeUndefined();
      expect(github.lastTree.base_tree).toBeTruthy();
      expect(github.refUpdates).toBe(1);
    });

    it("does not change the sync's cursor", async function () {
      github = fakeGithub();
      await connect({ last_commit_sha: "cursor" });
      await commitChanges(this.blog.id, [{ path: "b.txt", contents: "x" }]);
      expect((await database.get(this.blog.id)).last_commit_sha).toBe("cursor");
    });

    it("commits many files together with a count in the message", async function () {
      github = fakeGithub();
      await connect();

      await commitChanges(this.blog.id, [
        { path: "a.txt", contents: Buffer.from("a") },
        { path: "dir/b.txt", contents: "b" },
      ]);

      expect(github.committed()).toEqual({
        "a.txt": sha("a"),
        "dir/b.txt": sha("b"),
      });
      expect(github.lastCommit.message).toBe("Update 2 files");
      expect(github.count("createCommit")).toBe(1);
    });

    it("uses the message given and reads files from disk", async function () {
      github = fakeGithub();
      await connect();
      await fs.outputFile(join(scratch, "x.bin"), "from disk");

      await commitChanges(
        this.blog.id,
        [{ path: "x.bin", sourcePath: join(scratch, "x.bin") }],
        { message: "Import" }
      );

      expect(github.committed()).toEqual({ "x.bin": sha("from disk") });
      expect(github.lastCommit.message).toBe("Import");
    });

    it("puts the site's folder in front of every path", async function () {
      github = fakeGithub({
        files: { "other/keep.txt": sha("k"), "docs/old.txt": sha("o") },
      });
      await connect({ path: "docs" });

      await commitChanges(this.blog.id, [
        { path: "a.txt", contents: "a" },
        { path: "/sub/b.txt", contents: "b" },
        { path: "old.txt", remove: true },
      ]);

      expect(github.committed()).toEqual({
        "other/keep.txt": sha("k"),
        "docs/a.txt": sha("a"),
        "docs/sub/b.txt": sha("b"),
      });
    });

    it("removes a file, and ignores one the repository lacks", async function () {
      github = fakeGithub({ files: { "a.txt": sha("a"), "b.txt": sha("b") } });
      await connect();

      await commitChanges(this.blog.id, [
        { path: "a.txt", remove: true },
        { path: "never/there.txt", remove: true },
      ]);

      expect(github.committed()).toEqual({ "b.txt": sha("b") });
      expect(github.lastCommit.message).toBe("Update 2 files");
    });

    it("makes no commit when the only removal is of a missing path", async function () {
      github = fakeGithub({ files: { "a.txt": sha("a") } });
      await connect();

      const result = await commitChanges(this.blog.id, [
        { path: "missing.txt", remove: true },
      ]);

      expect(result.sha).toBeNull();
      expect(github.count("createCommit")).toBe(0);
    });

    it("removes every file under a folder", async function () {
      github = fakeGithub({
        files: {
          "docs/a.txt": sha("a"),
          "docs/deep/b.txt": sha("b"),
          "docs.txt": sha("d"),
          "keep.txt": sha("k"),
        },
      });
      await connect();

      await commitChanges(this.blog.id, [{ path: "/docs", remove: true }]);

      expect(github.committed()).toEqual({
        "docs.txt": sha("d"),
        "keep.txt": sha("k"),
      });
      expect(github.lastCommit.message).toBe("Remove /docs");
      expect(github.count("createCommit")).toBe(1);
    });

    it("makes no commit when nothing changed", async function () {
      github = fakeGithub({ files: { "a.txt": sha("a") } });
      await connect();

      const result = await commitChanges(this.blog.id, [
        { path: "a.txt", contents: "a" },
      ]);

      expect(result).toEqual({ sha: null });
      expect(github.count("createCommit")).toBe(0);
      expect(github.refUpdates).toBe(0);
    });

    it("refuses the whole batch before any request when a path is bad", async function () {
      github = fakeGithub();
      await connect();

      for (const bad of ["../escape.txt", "a/../../b.txt", "x/.DS_Store", ""]) {
        const err = await rejection(
          commitChanges(this.blog.id, [
            { path: "fine.txt", contents: "ok" },
            { path: bad, contents: "no" },
          ])
        );
        expect(err.code).toBe("GITHUB_BAD_PATH");
      }

      expect(github.requests).toEqual([]);
    });

    it("refuses a file over 100 MB before any request", async function () {
      github = fakeGithub();
      await connect();
      const big = join(scratch, "big.bin");
      const handle = await fs.open(big, "w");
      await fs.ftruncate(handle, 100 * 1024 * 1024 + 1);
      await fs.close(handle);

      const err = await rejection(
        commitChanges(this.blog.id, [{ path: "big.bin", sourcePath: big }])
      );

      expect(err.code).toBe("GITHUB_FILE_TOO_LARGE");
      expect(github.requests).toEqual([]);
    });

    it("throws GITHUB_NOT_CONNECTED without a repository", async function () {
      github = fakeGithub();
      const err = await rejection(
        commitChanges(this.blog.id, [{ path: "a.txt", contents: "a" }])
      );
      expect(err.code).toBe("GITHUB_NOT_CONNECTED");
    });

    it("stops when the signal has aborted", async function () {
      github = fakeGithub();
      await connect();
      const controller = new AbortController();
      controller.abort();

      const err = await rejection(
        commitChanges(this.blog.id, [{ path: "a.txt", contents: "a" }], {
          signal: controller.signal,
        })
      );

      expect(err.name).toBe("AbortError");
      expect(github.requests).toEqual([]);
    });

    describe("replace", function () {
      it("makes the whole repository exactly the given files", async function () {
        github = fakeGithub({
          files: { "a.txt": sha("a"), "dir/old.txt": sha("o") },
        });
        await connect();

        await commitChanges(
          this.blog.id,
          [
            { path: "a.txt", contents: "a" },
            { path: "new.txt", contents: "n" },
          ],
          { replace: true }
        );

        expect(github.lastTree.base_tree).toBeUndefined();
        expect(github.committed()).toEqual({
          "a.txt": sha("a"),
          "new.txt": sha("n"),
        });
      });

      it("replaces only the site's folder and keeps the rest", async function () {
        github = fakeGithub({
          files: {
            "docs/a.txt": sha("a"),
            "docs/gone/b.txt": sha("b"),
            "README.md": sha("r"),
            "other/c.txt": sha("c"),
          },
        });
        await connect({ path: "docs" });

        await commitChanges(
          this.blog.id,
          [
            { path: "a.txt", contents: "a2" },
            { path: "new.txt", contents: "n" },
          ],
          { replace: true }
        );

        expect(github.committed()).toEqual({
          "docs/a.txt": sha("a2"),
          "docs/new.txt": sha("n"),
          "README.md": sha("r"),
          "other/c.txt": sha("c"),
        });
      });

      it("makes no commit when the folder already matches", async function () {
        github = fakeGithub({ files: { "docs/a.txt": sha("a") } });
        await connect({ path: "docs" });

        const result = await commitChanges(
          this.blog.id,
          [{ path: "a.txt", contents: "a" }],
          { replace: true }
        );

        expect(result.sha).toBeNull();
      });
    });

    describe("a branch that moves", function () {
      it("rebuilds on the new tip and tries again", async function () {
        github = fakeGithub({ files: { "a.txt": sha("a") } });
        await connect();
        let moved = false;
        github.beforeRefUpdate = function (state) {
          if (moved) return;
          moved = true;
          state.pushFile("pushed.txt", "p");
        };

        const result = await commitChanges(this.blog.id, [
          { path: "mine.txt", contents: "m" },
        ]);

        expect(github.refUpdates).toBe(2);
        expect(result.sha).toBe(github.tip);
        expect(github.committed()).toEqual({
          "a.txt": sha("a"),
          "pushed.txt": sha("p"),
          "mine.txt": sha("m"),
        });
        // The blob is made once, whatever the attempts
        expect(github.count("createBlob")).toBe(1);
      });

      it("gives up with GITHUB_BRANCH_BUSY after 5 attempts", async function () {
        github = fakeGithub();
        await connect();
        let n = 0;
        github.beforeRefUpdate = (state) => state.pushFile("p" + n++, "p");

        const err = await rejection(
          commitChanges(this.blog.id, [{ path: "mine.txt", contents: "m" }])
        );

        expect(err.code).toBe("GITHUB_BRANCH_BUSY");
        expect(github.refUpdates).toBe(5);
      });
    });

    describe("an empty repository", function () {
      it("makes the first commit with the Contents API", async function () {
        github = fakeGithub({ empty: true });
        await connect();

        const result = await commitChanges(this.blog.id, [
          { path: "/a.txt", contents: "a" },
        ]);

        expect(result.sha).toBe("commit-first");
        expect(github.contentsBody.branch).toBe("main");
        expect(github.contentsBody.message).toBe("Update /a.txt");
        expect(github.count("createCommit")).toBe(0);
        expect(github.committed()).toEqual({ "a.txt": sha("a") });
      });

      it("puts the rest on top of the first file", async function () {
        github = fakeGithub({ empty: true });
        await connect({ path: "docs" });

        await commitChanges(this.blog.id, [
          { path: "a.txt", contents: "a" },
          { path: "b.txt", contents: "b" },
        ]);

        expect(github.count("putContents")).toBe(1);
        expect(github.committed()).toEqual({
          "docs/a.txt": sha("a"),
          "docs/b.txt": sha("b"),
        });
        expect(github.lastCommit.parents).toEqual(["commit-first"]);
      });

      it("has nothing to remove", async function () {
        github = fakeGithub({ empty: true });
        await connect();
        const result = await commitChanges(this.blog.id, [
          { path: "a.txt", remove: true },
        ]);
        expect(result.sha).toBeNull();
      });
    });

    it("records each written file's blob SHA by the SHA-1 of its bytes", async function () {
      github = fakeGithub();
      await connect();

      await commitChanges(this.blog.id, [{ path: "a.txt", contents: "a" }]);

      const known = await hashes.load(this.blog.id);
      const sha1 = crypto.createHash("sha1").update("a").digest("hex");
      expect(known.get(sha1)).toBe(sha("a").slice(0, 24));
    });

    it("records nothing when no commit was made", async function () {
      github = fakeGithub({ files: { "a.txt": sha("a") } });
      await connect();
      await commitChanges(this.blog.id, [{ path: "a.txt", contents: "a" }]);
      const known = await hashes.load(this.blog.id);
      const sha1 = crypto.createHash("sha1").update("a").digest("hex");
      expect(known.get(sha1)).toBeUndefined();
    });
  });

  describe("write", function () {
    it("commits, then writes the folder", async function () {
      github = fakeGithub();
      await connect();
      const order = [];
      storage.write.and.callFake(async () => order.push("folder"));
      github.beforeRefUpdate = () => order.push("commit");

      await write(this.blog.id, "/Drafts/post.txt", "body");

      expect(order).toEqual(["commit", "folder"]);
      expect(storage.write).toHaveBeenCalledWith(
        this.blog.id,
        "/Drafts/post.txt",
        "body"
      );
      expect(github.committed()).toEqual({ "Drafts/post.txt": sha("body") });
    });

    it("leaves the folder alone when the commit fails", async function () {
      github = fakeGithub();
      await connect();
      github.failRef = true;

      const err = await rejection(write(this.blog.id, "a.txt", "a"));

      expect(err).toBeTruthy();
      expect(storage.write).not.toHaveBeenCalled();
    });

    it("refuses an ignored path", async function () {
      github = fakeGithub();
      await connect();
      const err = await rejection(write(this.blog.id, "/.DS_Store", "x"));
      expect(err.message).toMatch(/ignored/);
      expect(github.requests).toEqual([]);
    });
  });

  describe("remove", function () {
    it("commits the removal, then removes from the folder", async function () {
      github = fakeGithub({ files: { "a.txt": sha("a") } });
      await connect();

      await remove(this.blog.id, "/a.txt");

      expect(github.committed()).toEqual({});
      expect(storage.remove).toHaveBeenCalledWith(this.blog.id, "/a.txt");
    });

    it("still clears Blot's folder for a path GitHub lacks", async function () {
      github = fakeGithub({ files: { "a.txt": sha("a") } });
      await connect();

      await remove(this.blog.id, "/gone.txt");

      expect(github.count("createCommit")).toBe(0);
      expect(storage.remove).toHaveBeenCalled();
    });

    it("removes a folder's files in one commit", async function () {
      github = fakeGithub({
        files: { "dir/a.txt": sha("a"), "dir/b/c.txt": sha("c"), z: sha("z") },
      });
      await connect();

      await remove(this.blog.id, "/dir");

      expect(github.committed()).toEqual({ z: sha("z") });
      expect(github.count("createCommit")).toBe(1);
    });

    it("leaves the folder alone when the commit fails", async function () {
      github = fakeGithub({ files: { "a.txt": sha("a") } });
      await connect();
      github.failRef = true;

      await rejection(remove(this.blog.id, "a.txt"));

      expect(storage.remove).not.toHaveBeenCalled();
    });
  });

  describe("writeMany", function () {
    it("makes one commit, then copies each file in", async function () {
      github = fakeGithub();
      await connect();
      await fs.outputFile(join(scratch, "1"), "one");
      await fs.outputFile(join(scratch, "2"), "two");

      await writeMany(this.blog.id, [
        { path: "/a.txt", sourcePath: join(scratch, "1") },
        { path: "/dir/b.txt", sourcePath: join(scratch, "2") },
      ]);

      expect(github.count("createCommit")).toBe(1);
      expect(github.committed()).toEqual({
        "a.txt": sha("one"),
        "dir/b.txt": sha("two"),
      });
      expect(storage.writeFrom).toHaveBeenCalledTimes(2);
      expect(storage.writeFrom).toHaveBeenCalledWith(
        this.blog.id,
        "/dir/b.txt",
        join(scratch, "2")
      );
    });

    it("refuses a batch with an ignored or .. path before any request", async function () {
      github = fakeGithub();
      await connect();
      await fs.outputFile(join(scratch, "1"), "one");

      for (const bad of ["/x/.DS_Store", "/../up.txt"]) {
        await rejection(
          writeMany(this.blog.id, [
            { path: "/a.txt", sourcePath: join(scratch, "1") },
            { path: bad, sourcePath: join(scratch, "1") },
          ])
        );
      }

      expect(github.requests).toEqual([]);
      expect(storage.writeFrom).not.toHaveBeenCalled();
    });
  });
});
