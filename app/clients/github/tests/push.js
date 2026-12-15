describe("github push webhook", function () {
  const express = require("express");
  const fetch = require("node-fetch");
  const crypto = require("crypto");
  const config = require("config");
  const database = require("clients/github/database");
  const events = require("clients/github/events");
  const site = require("clients/github/routes/site");
  const { followUps } = require("clients/github/sync");
  const push = require("clients/github/events/push");

  const redis = require("models/client");

  const DOCS = "blog_github_push_docs_";
  let repoId, docs, blog, arm, run;

  beforeEach(async function () {
    repoId = 1e6 + Math.floor(Math.random() * 1e9);
    docs = DOCS + repoId;
    blog = "blog_github_push_blog_" + repoId;

    spyOn(console, "log");
    arm = spyOn(followUps, "arm").and.returnValue(Promise.resolve(42));
    run = spyOn(followUps, "run").and.returnValue(Promise.resolve());

    for (const [id, path] of [
      [docs, "docs"],
      [blog, "blog"],
    ]) {
      await database.claim(id, repoId, path);
      await database.set(id, {
        installation_id: 1,
        owner: "o",
        repo: "r",
        repo_id: repoId,
        branch: "main",
        path,
      });
    }
  });

  afterEach(async function () {
    await database.drop(docs);
    await database.drop(blog);
    await redis.del(database.keys.repo(repoId));
  });

  // A commit as GitHub lists it, with all three file lists
  function commit(files) {
    return Object.assign({ added: [], modified: [], removed: [] }, files);
  }

  function payload(extra) {
    return Object.assign(
      {
        ref: "refs/heads/main",
        after: "c2",
        repository: { id: repoId, default_branch: "main" },
        commits: [commit({ modified: ["docs/a.md"] })],
      },
      extra
    );
  }

  async function handle(extra) {
    const result = await push(payload(extra), { delivery: "d1" });
    if (result) await result.synced;
    return run.calls.allArgs().map((args) => args[0]);
  }

  it("syncs only the sites whose folder a push touches", async function () {
    expect(await handle()).toEqual([docs]);
    expect(arm).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(docs, 42);
  });

  it("matches a folder by whole path segments", async function () {
    const changed = await handle({
      commits: [commit({ added: ["docs-old/a.md", "blogging/b.md"] })],
    });
    expect(changed).toEqual([]);
  });

  it("counts removed and added files too", async function () {
    expect(
      await handle({ commits: [commit({ removed: ["blog/old.md"] })] })
    ).toEqual([blog]);
  });

  it("syncs every site when the push was forced", async function () {
    expect((await handle({ forced: true })).sort()).toEqual(
      [blog, docs].sort()
    );
  });

  it("syncs every site when GitHub left commits out", async function () {
    const commits = [commit({ modified: ["README.md"] })];
    expect((await handle({ commits, size: 25 })).sort()).toEqual(
      [blog, docs].sort()
    );
  });

  it("syncs every site when the commit list is full or empty", async function () {
    const full = [];
    for (let i = 0; i < 20; i++) full.push(commit({ modified: ["README.md"] }));
    expect((await handle({ commits: full })).length).toBe(2);

    run.calls.reset();
    expect((await handle({ commits: [] })).length).toBe(2);
  });

  it("ignores pushes to other branches and tags", async function () {
    expect(await handle({ ref: "refs/heads/feature" })).toEqual([]);
    expect(await handle({ ref: "refs/tags/v1" })).toEqual([]);
    expect(await handle({ deleted: true })).toEqual([]);
    expect(arm).not.toHaveBeenCalled();
  });

  it("ignores a site that saved another branch", async function () {
    await database.set(docs, { branch: "master" });
    expect(await handle({ forced: true })).toEqual([blog]);
  });

  it("ignores a repository no site uses", async function () {
    const result = await push(
      payload({ repository: { id: repoId + 1, default_branch: "main" } }),
      {}
    );
    expect(result).toBeUndefined();
  });

  it("arms before it resolves and does not wait for the syncs", async function () {
    let armed = false;
    arm.and.callFake(async function () {
      await new Promise((resolve) => setTimeout(resolve, 20));
      armed = true;
      return 7;
    });
    run.and.returnValue(new Promise(() => {}));

    const result = await push(payload(), {});

    expect(armed).toBe(true);
    expect(result.synced).toBeDefined();
  });

  it("still syncs a site it couldn't arm", async function () {
    spyOn(console, "error");
    arm.and.callFake(async function () {
      throw new Error("redis down");
    });

    expect(await handle()).toEqual([docs]);
    expect(run).toHaveBeenCalledWith(docs, undefined);
  });

  describe("the webhook route", function () {
    const SECRET = "push-spec-secret";
    let server, url, originalSecret;

    beforeEach(function (done) {
      originalSecret = config.github.webhook_secret;
      config.github.webhook_secret = SECRET;
      const app = express();
      app.use("/clients/github", site);
      server = app.listen(0, function () {
        url =
          "http://127.0.0.1:" +
          server.address().port +
          "/clients/github/webhook";
        done();
      });
    });

    afterEach(function (done) {
      config.github.webhook_secret = originalSecret;
      server.close(done);
    });

    it("answers a push once its handler has armed the sites", async function () {
      const order = [];
      spyOn(events.handlers, "push").and.callFake(async function () {
        await new Promise((resolve) => setTimeout(resolve, 50));
        order.push("armed");
      });
      const body = JSON.stringify(payload());
      const res = await fetch(url, {
        method: "POST",
        body,
        headers: {
          "Content-Type": "application/json",
          "X-GitHub-Event": "push",
          "X-GitHub-Delivery": "d1",
          "X-Hub-Signature-256":
            "sha256=" +
            crypto.createHmac("sha256", SECRET).update(body).digest("hex"),
        },
      });
      order.push("answered");

      expect(res.status).toBe(200);
      expect(order).toEqual(["armed", "answered"]);
    });
  });
});
