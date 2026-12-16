describe("github changes on GitHub", function () {
  const database = require("clients/github/database");
  const events = require("clients/github/events");
  const api = require("clients/github/api");
  const { followUps } = require("clients/github/sync");
  const redis = require("models/client");
  const getHealth = require("clients/github/getHealth");

  global.test.blog();

  let repoId, installationId, userId, run, forget;

  function randomID() {
    return 1e6 + Math.floor(Math.random() * 1e9);
  }

  beforeEach(async function () {
    repoId = randomID();
    installationId = randomID();
    userId = randomID();
    spyOn(console, "log");
    run = spyOn(followUps, "run").and.returnValue(Promise.resolve());
    forget = spyOn(api, "forgetInstallationToken");

    await database.claim(this.blog.id, repoId, "docs");
    await database.set(this.blog.id, {
      installation_id: installationId,
      github_user_id: userId,
      user_token: "ut",
      refresh_token: "rt",
      owner: "old",
      repo: "old-name",
      repo_id: repoId,
      branch: "main",
      path: "docs",
      last_commit_sha: "abc",
    });
  });

  afterEach(async function () {
    await database.drop(this.blog.id);
    await redis.del([
      database.keys.repo(repoId),
      database.keys.installation(installationId),
      database.keys.user(userId),
    ]);
  });

  function send(event, payload) {
    return events.dispatch({ event, delivery: "d", payload });
  }

  describe("installation", function () {
    it("marks sites when the App is suspended", async function () {
      await send("installation", {
        action: "suspend",
        installation: { id: installationId },
      });

      const record = await database.get(this.blog.id);
      expect(record.error).toBe("REAUTH_REQUIRED");
      expect(record.error_since).toBeGreaterThan(0);
      expect(forget).toHaveBeenCalledWith(installationId);
      expect(run).not.toHaveBeenCalled();
    });

    it("keeps how long a site has been cut off", async function () {
      await database.set(this.blog.id, {
        error: "REAUTH_REQUIRED",
        error_since: 1234,
      });
      await send("installation", {
        action: "deleted",
        installation: { id: installationId },
      });
      expect((await database.get(this.blog.id)).error_since).toBe(1234);
    });

    it("clears the error and syncs when the App is unsuspended", async function () {
      await database.set(this.blog.id, { error: "REAUTH_REQUIRED" });
      await send("installation", {
        action: "unsuspend",
        installation: { id: installationId },
      });

      const record = await database.get(this.blog.id);
      expect(record.error).toBe("");
      expect(record.error_since).toBe(0);
      expect(run).toHaveBeenCalledWith(this.blog.id);
    });

    it("only logs when installed", async function () {
      await send("installation", {
        action: "created",
        installation: { id: installationId },
      });
      expect((await database.get(this.blog.id)).error).toBe("");
      expect(run).not.toHaveBeenCalled();
    });
  });

  describe("installation_repositories", function () {
    it("marks sites whose repository was removed", async function () {
      await send("installation_repositories", {
        action: "removed",
        installation: { id: installationId },
        repositories_removed: [{ id: repoId }, { id: randomID() }],
      });
      expect((await database.get(this.blog.id)).error).toBe("SOURCE_MISSING");
    });

    it("clears and syncs sites whose repository was added", async function () {
      await database.set(this.blog.id, { error: "SOURCE_MISSING" });
      await send("installation_repositories", {
        action: "added",
        installation: { id: installationId },
        repositories_added: [{ id: repoId }],
      });
      expect((await database.get(this.blog.id)).error).toBe("");
      expect(run).toHaveBeenCalledWith(this.blog.id);
    });

    it("leaves a healthy site alone when its repository is added", async function () {
      await send("installation_repositories", {
        action: "added",
        installation: { id: installationId },
        repositories_added: [{ id: repoId }],
      });
      expect(run).not.toHaveBeenCalled();
    });
  });

  describe("repository", function () {
    it("follows a rename and a transfer", async function () {
      await send("repository", {
        action: "renamed",
        repository: { id: repoId, name: "new-name", owner: { login: "old" } },
      });
      await send("repository", {
        action: "transferred",
        repository: { id: repoId, name: "new-name", owner: { login: "new" } },
      });
      const record = await database.get(this.blog.id);
      expect(record.repo).toBe("new-name");
      expect(record.owner).toBe("new");
      expect(record.repo_id).toBe(repoId);
    });

    it("marks sites when the repository is deleted", async function () {
      await send("repository", {
        action: "deleted",
        repository: { id: repoId },
      });
      expect((await database.get(this.blog.id)).error).toBe("SOURCE_MISSING");
    });

    it("saves a new default branch and syncs every file", async function () {
      await send("repository", {
        action: "edited",
        changes: { default_branch: { from: "main" } },
        repository: { id: repoId, default_branch: "trunk" },
      });
      const record = await database.get(this.blog.id);
      expect(record.branch).toBe("trunk");
      expect(record.last_commit_sha).toBe("");
      expect(run).toHaveBeenCalledWith(this.blog.id);
    });

    it("ignores other edits, archiving and unarchiving", async function () {
      for (const [action, changes] of [
        ["edited", { description: {} }],
        ["archived", undefined],
        ["unarchived", undefined],
      ]) {
        await send("repository", {
          action,
          changes,
          repository: { id: repoId, default_branch: "trunk" },
        });
      }
      const record = await database.get(this.blog.id);
      expect(record.branch).toBe("main");
      expect(record.error).toBe("");
      expect(run).not.toHaveBeenCalled();
    });
  });

  describe("github_app_authorization", function () {
    it("removes the person's tokens and nothing else", async function () {
      await send("github_app_authorization", {
        action: "revoked",
        sender: { id: userId },
      });
      const record = await database.get(this.blog.id);
      expect(record.user_token).toBe("");
      expect(record.refresh_token).toBe("");
      expect(record.error).toBe("");
      expect(record.repo_id).toBe(repoId);
      expect(record.installation_id).toBe(installationId);
    });
  });

  describe("getHealth", function () {
    it("is ok with no record", async function () {
      expect((await getHealth("blog_github_no_record")).state).toBe("ok");
    });

    it("is ok for a healthy site", async function () {
      expect((await getHealth(this.blog.id)).state).toBe("ok");
    });

    for (const code of ["REAUTH_REQUIRED", "SOURCE_MISSING"]) {
      it("reports " + code + " with how long", async function () {
        await database.set(this.blog.id, { error: code, error_since: 99 });
        const result = await getHealth(this.blog.id);
        expect(result.state).toBe("error");
        expect(result.issues[0].code).toBe(code);
        expect(result.issues[0].since).toBe(99);
      });
    }

    it("reports a failed setup as a sync problem", async function () {
      spyOn(database, "get").and.returnValue(
        Promise.resolve({ error: "SETUP_FAILED" })
      );
      const result = await getHealth(this.blog.id);
      expect(result.issues[0].code).toBe("SYNC_ERROR");
    });

    it("is syncing while a setup is preparing", async function () {
      spyOn(database, "get").and.returnValue(
        Promise.resolve({ error: "", preparing: "1" })
      );
      expect((await getHealth(this.blog.id)).state).toBe("syncing");
    });
  });
});
