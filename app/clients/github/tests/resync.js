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
});
