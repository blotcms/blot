describe("github resync", function () {
  const nock = require("nock");
  const database = require("clients/github/database");
  const resync = require("clients/github/resync");
  const api = require("clients/github/api");
  const hashes = require("clients/github/util/hashes");

  global.test.blog();

  const API = "https://api.github.com";

  beforeEach(function () {
    nock.disableNetConnect();
    spyOn(console, "log");
  });

  afterEach(async function () {
    nock.cleanAll();
    nock.enableNetConnect();
    await database.drop(this.blog.id);
    await hashes.drop(this.blog.id);
  });

  it("refuses a site with no repository yet", async function () {
    let error;
    try {
      await resync(
        this.blog.id,
        () => {},
        async () => {}
      );
    } catch (err) {
      error = err;
    }

    expect(error.code).toBe("GITHUB_NOT_CONNECTED");
  });

  it("refuses a site whose setup is unfinished or failed", async function () {
    const storage = require("storage/folder");
    await storage.write(this.blog.id, "/a.md", "a");
    spyOn(api, "installationToken").and.returnValue(Promise.resolve("t"));

    for (const changes of [
      { preparing: Date.now(), choosing: Date.now() },
      { preparing: Date.now() },
      { preparing: 0, error: "SETUP_FAILED" },
    ]) {
      await database.set(this.blog.id, {
        installation_id: 1,
        owner: "o",
        repo: "r",
        repo_id: 1e6 + Math.floor(Math.random() * 1e9),
        branch: "main",
        choosing: 0,
        error: "",
        ...changes,
      });

      let error;
      try {
        await resync(
          this.blog.id,
          () => {},
          async () => {}
        );
      } catch (err) {
        error = err;
      }

      expect(error.code).toBe("GITHUB_SETUP_INCOMPLETE");
      expect(await storage.exists(this.blog.id, "/a.md")).toBe(true);
    }

    expect(api.installationToken).not.toHaveBeenCalled();
  });

  it("compares every file even when the tip is the last commit synced", async function () {
    const repoId = 1e6 + Math.floor(Math.random() * 1e9);
    spyOn(api, "installationToken").and.returnValue(Promise.resolve("t"));
    await database.set(this.blog.id, {
      installation_id: 1,
      owner: "o",
      repo: "r",
      repo_id: repoId,
      branch: "main",
      last_commit_sha: "c1",
    });
    nock(API)
      .get("/repos/o/r/branches/main")
      .reply(200, {
        name: "main",
        commit: { sha: "c1", commit: { tree: { sha: "t1" } } },
      });
    nock(API)
      .get("/repos/o/r/git/trees/t1")
      .query({ recursive: 1 })
      .reply(200, { sha: "t1", truncated: false, tree: [] });

    const updated = [];
    const summary = await resync(
      this.blog.id,
      () => {},
      async (path) => updated.push(path)
    );

    expect(nock.isDone()).toBe(true);
    expect(summary.failed).toBe(0);
    await database.drop(this.blog.id);
  });
  it("builds each changed file once it is in the folder", async function () {
    const storage = require("storage/folder");
    const blobSha = require("clients/github/util/blobSha");
    const repoId = 1e6 + Math.floor(Math.random() * 1e9);
    const blogID = this.blog.id;
    spyOn(api, "installationToken").and.returnValue(Promise.resolve("t"));
    await database.set(blogID, {
      installation_id: 1,
      owner: "o",
      repo: "r",
      repo_id: repoId,
      branch: "main",
    });
    nock(API)
      .get("/repos/o/r/branches/main")
      .reply(200, {
        name: "main",
        commit: { sha: "c1", commit: { tree: { sha: "t1" } } },
      });
    nock(API)
      .get("/repos/o/r/git/trees/t1")
      .query({ recursive: 1 })
      .reply(200, {
        sha: "t1",
        truncated: false,
        tree: [
          {
            path: "post.md",
            mode: "100644",
            type: "blob",
            sha: blobSha("hello"),
            size: 5,
          },
        ],
      });
    nock(API)
      .get("/repos/o/r/git/blobs/" + blobSha("hello"))
      .reply(200, Buffer.from("hello"), {
        "Content-Type": "application/vnd.github.raw",
      });

    const built = [];
    await resync(
      blogID,
      () => {},
      async (path) => {
        built.push([path, (await storage.read(blogID, path)).toString()]);
      }
    );

    expect(built).toEqual([["/post.md", "hello"]]);
    await database.drop(blogID);
  });
});
