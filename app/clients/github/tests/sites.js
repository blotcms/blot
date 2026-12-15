describe("github changes on GitHub during setup", function () {
  const database = require("clients/github/database");
  const sync = require("clients/github/sync");
  const installation = require("clients/github/events/installation");
  const installationRepositories = require("clients/github/events/installation_repositories");
  const repository = require("clients/github/events/repository");
  const { mark, clear } = require("clients/github/events/sites");

  global.test.blog();

  let repoId, installationId;

  beforeEach(async function () {
    spyOn(console, "log");
    spyOn(sync.followUps, "run").and.returnValue(Promise.resolve());
    repoId = 1e6 + Math.floor(Math.random() * 1e9);
    installationId = 1e6 + Math.floor(Math.random() * 1e9);
    await database.claim(this.blog.id, repoId, "");
  });

  afterEach(async function () {
    await database.drop(this.blog.id);
  });

  async function connect(extra) {
    await database.set(this.blog.id, {
      installation_id: installationId,
      owner: "o",
      repo: "r",
      repo_id: repoId,
      branch: "main",
      preparing: 0,
      error: "",
      ...extra,
    });
  }

  it("marks and clears a connected site", async function () {
    await connect.call(this);

    await mark(this.blog.id, "SOURCE_MISSING");
    expect((await database.get(this.blog.id)).error).toBe("SOURCE_MISSING");

    await clear(this.blog.id, "SOURCE_MISSING");
    expect((await database.get(this.blog.id)).error).toBe("");
  });

  it("leaves a failed setup's SETUP_FAILED in place", async function () {
    await connect.call(this, { error: "SETUP_FAILED" });

    await installation(
      { action: "suspend", installation: { id: installationId } },
      { delivery: "d1" }
    );
    expect((await database.get(this.blog.id)).error).toBe("SETUP_FAILED");

    await installation(
      { action: "unsuspend", installation: { id: installationId } },
      { delivery: "d2" }
    );
    expect((await database.get(this.blog.id)).error).toBe("SETUP_FAILED");

    await installationRepositories(
      {
        action: "removed",
        installation: { id: installationId },
        repositories_removed: [{ id: repoId }],
      },
      { delivery: "d3" }
    );
    await repository(
      { action: "deleted", repository: { id: repoId } },
      { delivery: "d4" }
    );
    expect((await database.get(this.blog.id)).error).toBe("SETUP_FAILED");
  });

  it("leaves a site whose first copy is running alone", async function () {
    await connect.call(this, { preparing: Date.now() });

    await installation(
      { action: "deleted", installation: { id: installationId } },
      { delivery: "d1" }
    );

    const record = await database.get(this.blog.id);
    expect(record.error).toBe("");
    expect(record.preparing).toBeGreaterThan(0);
  });
});
