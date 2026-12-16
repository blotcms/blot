describe("github access check", function () {
  const nock = require("nock");
  const Blog = require("models/blog");
  const storage = require("storage/folder");
  const api = require("clients/github/api");
  const database = require("clients/github/database");
  const access = require("clients/github/access");
  const getHealth = require("clients/github/getHealth");
  const init = require("clients/github/init");
  const pull = require("clients/github/sync/pull");
  const commitChanges = require("clients/github/commit");
  const write = require("clients/github/write");
  const remove = require("clients/github/remove");
  const writeMany = require("clients/github/writeMany");
  const redis = require("models/client");

  global.test.blog();

  let repoId, userId;

  function coded(code) {
    return Object.assign(new Error(code), { code });
  }

  async function rejection(promise) {
    try {
      await promise;
    } catch (err) {
      return err;
    }
    throw new Error("Expected a rejection");
  }

  beforeEach(async function () {
    repoId = 1e6 + Math.floor(Math.random() * 1e9);
    userId = 1e6 + Math.floor(Math.random() * 1e9);
    nock.disableNetConnect();
    spyOn(console, "log");
    spyOn(console, "error");

    spyOn(api, "installationToken").and.returnValue(Promise.resolve("token"));
    spyOn(api, "getUserById").and.callFake(async () => ({
      id: userId,
      login: "octocat",
    }));
    spyOn(api, "getCollaboratorPermission").and.callFake(async () => ({
      permission: "write",
      role_name: "write",
      user: { permissions: { push: true } },
    }));
    // The tip is the commit already synced: a pull that runs finds nothing
    spyOn(api, "getBranch").and.callFake(async () => ({
      name: "main",
      sha: "c1",
      tree_sha: "t1",
    }));

    await database.claim(this.blog.id, repoId, "");
    await database.set(this.blog.id, {
      installation_id: 7,
      github_user_id: userId,
      github_login: "octocat",
      owner: "o",
      repo: "r",
      repo_id: repoId,
      branch: "main",
      last_commit_sha: "c1",
    });
    await Blog.set(this.blog.id, { client: "github" });
    spyOn(Blog, "getAllIDs").and.callFake(async () => [this.blog.id]);
  });

  afterEach(async function () {
    nock.cleanAll();
    nock.enableNetConnect();
    await database.drop(this.blog.id);
    await redis.del(database.keys.user(userId));
  });

  function lose() {
    api.getCollaboratorPermission.and.callFake(async () => ({
      permission: "read",
      role_name: "read",
      user: { permissions: { push: false, pull: true } },
    }));
  }

  describe("check", function () {
    it("finds push access by role or permission", async function () {
      const record = await database.get(this.blog.id);
      expect(await access.check(this.blog.id, record)).toBe("granted");

      api.getCollaboratorPermission.and.callFake(async () => ({
        permission: "write",
        role_name: "maintain",
        user: null,
      }));
      expect(await access.check(this.blog.id, record)).toBe("granted");

      lose();
      expect(await access.check(this.blog.id, record)).toBe("lost");
    });

    it("takes a collaborator GitHub doesn't know for no access", async function () {
      api.getCollaboratorPermission.and.callFake(async () => {
        throw coded("GITHUB_NOT_FOUND");
      });
      const record = await database.get(this.blog.id);
      expect(await access.check(this.blog.id, record)).toBe("lost");
    });

    it("asks with the account's current login and saves it", async function () {
      api.getUserById.and.callFake(async () => ({
        id: userId,
        login: "renamed",
      }));
      const record = await database.get(this.blog.id);

      expect(await access.check(this.blog.id, record)).toBe("granted");

      expect(api.getUserById).toHaveBeenCalledWith("token", userId, {
        signal: undefined,
      });
      expect(
        api.getCollaboratorPermission.calls.argsFor(0).slice(0, 4)
      ).toEqual(["token", "o", "r", "renamed"]);
      expect((await database.get(this.blog.id)).github_login).toBe("renamed");
    });

    it("can't say when GitHub fails or there is no token", async function () {
      const record = await database.get(this.blog.id);

      api.getCollaboratorPermission.and.callFake(async () => {
        throw coded("GITHUB_RATE_LIMITED");
      });
      expect(await access.check(this.blog.id, record)).toBe("unknown");

      api.getUserById.and.callFake(async () => {
        throw coded("GITHUB_UNAVAILABLE");
      });
      expect(await access.check(this.blog.id, record)).toBe("unknown");

      api.installationToken.and.callFake(async () => {
        throw coded("GITHUB_NOT_FOUND");
      });
      expect(await access.check(this.blog.id, record)).toBe("unknown");
    });
  });

  describe("the hourly check", function () {
    it("marks a site whose account lost access and skips its pull", async function () {
      lose();

      await init.validateAllBlogs();

      let record = await database.get(this.blog.id);
      expect(record.error).toBe("ACCESS_LOST");
      expect(record.error_since).toBeGreaterThan(0);
      expect(api.getBranch).not.toHaveBeenCalled();

      await database.set(this.blog.id, { error_since: 1234 });
      await init.validateAllBlogs();

      record = await database.get(this.blog.id);
      expect(record.error).toBe("ACCESS_LOST");
      expect(record.error_since).toBe(1234);
      expect(api.getBranch).not.toHaveBeenCalled();

      const health = await getHealth(this.blog.id);
      expect(health.issues[0].code).toBe("REAUTH_REQUIRED");
      expect(health.issues[0].message).toBe(
        "The GitHub account that connected this site, octocat, can no longer push to o/r. Reconnect with an account that can."
      );
    });

    it("clears the mark and syncs once access is back", async function () {
      await database.set(this.blog.id, {
        error: "ACCESS_LOST",
        error_since: 1234,
      });

      await init.validateAllBlogs();

      const record = await database.get(this.blog.id);
      expect(record.error).toBe("");
      expect(record.error_since).toBe(0);
      expect(api.getBranch).toHaveBeenCalled();
    });

    it("changes nothing when GitHub can't say", async function () {
      api.getCollaboratorPermission.and.callFake(async () => {
        throw coded("GITHUB_UNAVAILABLE");
      });

      await init.validateAllBlogs();
      expect((await database.get(this.blog.id)).error).toBe("");
      expect(api.getBranch).toHaveBeenCalled();

      api.getBranch.calls.reset();
      await database.set(this.blog.id, {
        error: "ACCESS_LOST",
        error_since: 1234,
      });

      await init.validateAllBlogs();
      const record = await database.get(this.blog.id);
      expect(record.error).toBe("ACCESS_LOST");
      expect(record.error_since).toBe(1234);
      expect(api.getBranch).not.toHaveBeenCalled();
    });

    it("leaves a site in setup alone", async function () {
      lose();
      await database.set(this.blog.id, { preparing: Date.now() });

      await init.validateAllBlogs();

      expect(api.getCollaboratorPermission).not.toHaveBeenCalled();
      expect((await database.get(this.blog.id)).error).toBe("");
    });
  });

  describe("while the site has lost access", function () {
    beforeEach(async function () {
      await database.set(this.blog.id, {
        error: "ACCESS_LOST",
        error_since: 1234,
      });
      await storage.write(this.blog.id, "/a.md", "a");
    });

    it("refuses to pull and keeps the folder and the mark", async function () {
      const err = await rejection(
        pull(this.blog.id, { queue: async () => {}, full: true })
      );

      expect(err.code).toBe("GITHUB_ACCESS_LOST");
      expect(api.getBranch).not.toHaveBeenCalled();
      expect(await storage.exists(this.blog.id, "/a.md")).toBe(true);
      const record = await database.get(this.blog.id);
      expect(record.error).toBe("ACCESS_LOST");
      expect(record.error_since).toBe(1234);
    });

    it("refuses Blot's writes and leaves the folder alone", async function () {
      spyOn(api, "createBlob");

      expect(
        (
          await rejection(
            commitChanges(this.blog.id, [{ path: "b.md", contents: "b" }])
          )
        ).code
      ).toBe("GITHUB_ACCESS_LOST");
      expect((await rejection(write(this.blog.id, "/b.md", "b"))).code).toBe(
        "GITHUB_ACCESS_LOST"
      );
      expect((await rejection(remove(this.blog.id, "/a.md"))).code).toBe(
        "GITHUB_ACCESS_LOST"
      );
      expect(
        (
          await rejection(
            writeMany(this.blog.id, [{ path: "/c.md", sourcePath: __filename }])
          )
        ).code
      ).toBe("GITHUB_ACCESS_LOST");

      expect(api.createBlob).not.toHaveBeenCalled();
      expect(await storage.exists(this.blog.id, "/a.md")).toBe(true);
      expect(await storage.exists(this.blog.id, "/b.md")).toBe(false);
      expect(await storage.exists(this.blog.id, "/c.md")).toBe(false);
    });
  });
});
