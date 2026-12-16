describe("github database", function () {
  const database = require("clients/github/database");
  const redis = require("models/client");

  global.test.blog();

  // IDs of their own, so lanes running at once can't collide
  function randomID() {
    return 1e6 + Math.floor(Math.random() * 1e9);
  }

  let repoId, otherRepoId, others, repos;

  beforeEach(function () {
    repoId = randomID();
    otherRepoId = randomID();
    others = [];
    repos = [repoId, otherRepoId];
  });

  afterEach(async function () {
    for (const id of [this.blog.id].concat(others)) await database.drop(id);
    for (const id of repos) {
      await redis.del([database.keys.repo(id), database.keys.lock(id)]);
    }
  });

  // Another site's ID, dropped after the spec
  function otherBlog() {
    const id = "blog_github_spec_" + randomID();
    others.push(id);
    return id;
  }

  describe("set, get and drop", function () {
    it("returns null for a site with no record", async function () {
      expect(await database.get(this.blog.id)).toBeNull();
    });

    it("saves a record and restores its numbers", async function () {
      await database.set(this.blog.id, {
        installation_id: 11,
        github_user_id: 22,
        github_login: "octocat",
        user_token: "ghu_token",
        refresh_token: "ghr_token",
        user_token_expires_at: 1000,
        owner: "octocat",
        repo: "blog",
        repo_id: repoId,
        branch: "main",
        path: "/docs/",
      });

      const record = await database.get(this.blog.id);

      expect(record.installation_id).toBe(11);
      expect(record.github_user_id).toBe(22);
      expect(record.repo_id).toBe(repoId);
      expect(record.user_token_expires_at).toBe(1000);
      expect(record.refresh_token_expires_at).toBe(0);
      expect(record.last_sync).toBe(0);
      expect(record.github_login).toBe("octocat");
      expect(record.path).toBe("docs");
      expect(record.last_commit_sha).toBe("");
      expect(record.error).toBe("");
    });

    it("applies partial changes and removes emptied fields", async function () {
      await database.set(this.blog.id, {
        owner: "a",
        repo: "b",
        branch: "main",
      });
      await database.set(this.blog.id, { branch: "trunk", repo: "" });

      const record = await database.get(this.blog.id);
      expect(record.owner).toBe("a");
      expect(record.branch).toBe("trunk");
      expect(record.repo).toBe("");
      expect(
        await redis.hExists(database.keys.record(this.blog.id), "repo")
      ).toBeFalsy();
    });

    it("clears error_since with the error", async function () {
      await database.set(this.blog.id, {
        owner: "octocat",
        error: "SOURCE_MISSING",
        error_since: 5,
      });
      await database.set(this.blog.id, { error: "" });

      const record = await database.get(this.blog.id);
      expect(record.error).toBe("");
      expect(record.error_since).toBe(0);
    });

    it("refuses unknown fields", async function () {
      let error;
      try {
        await database.set(this.blog.id, { nonsense: 1 });
      } catch (e) {
        error = e;
      }
      expect(error).toBeDefined();
    });

    it("keeps the indexes in step", async function () {
      const blogID = this.blog.id;
      const installation = randomID();
      const otherInstallation = randomID();
      const user = randomID();
      const otherUser = randomID();

      await database.set(blogID, {
        installation_id: installation,
        github_user_id: user,
        repo_id: repoId,
        path: "docs",
      });

      expect(await database.listBlogsByRepo(repoId)).toEqual([
        { blogID, path: "docs" },
      ]);
      expect(await database.listBlogsByInstallation(installation)).toEqual([
        blogID,
      ]);
      expect(await database.listBlogsByUser(user)).toEqual([blogID]);

      // A new folder is filed under the same repository
      await database.set(blogID, { path: "blog" });
      expect(await database.listBlogsByRepo(repoId)).toEqual([
        { blogID, path: "blog" },
      ]);

      // Moving to another repository, installation and user moves the entries
      await database.set(blogID, {
        installation_id: otherInstallation,
        github_user_id: otherUser,
        repo_id: otherRepoId,
      });

      expect(await database.listBlogsByRepo(repoId)).toEqual([]);
      expect(await database.listBlogsByRepo(otherRepoId)).toEqual([
        { blogID, path: "blog" },
      ]);
      expect(await database.listBlogsByInstallation(installation)).toEqual([]);
      expect(await database.listBlogsByInstallation(otherInstallation)).toEqual(
        [blogID]
      );
      expect(await database.listBlogsByUser(user)).toEqual([]);
      expect(await database.listBlogsByUser(otherUser)).toEqual([blogID]);

      // Clearing a field takes the site out of its index
      await database.set(blogID, { github_user_id: 0 });
      expect(await database.listBlogsByUser(otherUser)).toEqual([]);

      await database.drop(blogID);

      expect(await database.get(blogID)).toBeNull();
      expect(await database.listBlogsByRepo(otherRepoId)).toEqual([]);
      expect(await database.listBlogsByInstallation(otherInstallation)).toEqual(
        []
      );

      await redis.del([
        database.keys.installation(installation),
        database.keys.installation(otherInstallation),
        database.keys.user(user),
        database.keys.user(otherUser),
      ]);
    });
  });

  describe("normalize", function () {
    it("strips slashes and dots", function () {
      expect(database.normalize("")).toBe("");
      expect(database.normalize("/")).toBe("");
      expect(database.normalize(undefined)).toBe("");
      expect(database.normalize("/docs/")).toBe("docs");
      expect(database.normalize("docs//blog/./")).toBe("docs/blog");
      expect(database.normalize("Docs")).toBe("Docs");
    });

    it("refuses a path outside the repository", function () {
      expect(() => database.normalize("docs/../..")).toThrow();
    });
  });

  describe("claim", function () {
    // Whether site b can claim folder `second` once site a has `first`, in
    // a repository of their own
    async function conflict(first, second) {
      const repo = randomID();
      const a = otherBlog();
      const b = otherBlog();
      repos.push(repo);
      await database.claim(a, repo, first);
      try {
        await database.claim(b, repo, second);
        return null;
      } catch (err) {
        return err;
      }
    }

    it("refuses the same folder", async function () {
      const err = await conflict("docs", "docs");
      expect(err.code).toBe("GITHUB_FOLDER_TAKEN");
      expect(err.path).toBe("docs");
      expect(err.blogID).toBe(others[0]);
      expect(err.message).toContain("docs");
    });

    it("refuses a folder inside another site's", async function () {
      expect((await conflict("docs", "docs/blog")).code).toBe(
        "GITHUB_FOLDER_TAKEN"
      );
    });

    it("refuses a folder around another site's", async function () {
      expect((await conflict("docs/blog", "docs")).code).toBe(
        "GITHUB_FOLDER_TAKEN"
      );
    });

    it("refuses the whole repository once a folder is taken", async function () {
      expect((await conflict("docs", "")).code).toBe("GITHUB_FOLDER_TAKEN");
    });

    it("refuses any folder once the whole repository is taken", async function () {
      const err = await conflict("", "docs");
      expect(err.code).toBe("GITHUB_FOLDER_TAKEN");
      expect(err.path).toBe("");
    });

    it("refuses the same folder in another case", async function () {
      expect((await conflict("Docs", "docs")).code).toBe("GITHUB_FOLDER_TAKEN");
      expect((await conflict("docs/Blog", "DOCS")).code).toBe(
        "GITHUB_FOLDER_TAKEN"
      );
    });

    it("compares normalised folders", async function () {
      expect((await conflict("/docs/", "docs/blog/")).code).toBe(
        "GITHUB_FOLDER_TAKEN"
      );
    });

    it("allows folders side by side", async function () {
      expect(await conflict("docs", "blog")).toBeNull();
      expect(await conflict("docs", "docs2")).toBeNull();
      expect(await conflict("a/docs", "a/blog")).toBeNull();
    });

    it("allows the same folder in another repository", async function () {
      const a = otherBlog();
      const b = otherBlog();
      await database.claim(a, repoId, "docs");
      await database.claim(b, otherRepoId, "docs");
      expect(await database.listBlogsByRepo(otherRepoId)).toEqual([
        { blogID: b, path: "docs" },
      ]);
    });

    it("saves the folder in the record and the index", async function () {
      const blogID = this.blog.id;
      expect(await database.claim(blogID, repoId, "/docs/")).toBe("docs");

      const record = await database.get(blogID);
      expect(record.repo_id).toBe(repoId);
      expect(record.path).toBe("docs");
      expect(await database.listBlogsByRepo(repoId)).toEqual([
        { blogID, path: "docs" },
      ]);
    });

    it("lets a site move to another folder or repository", async function () {
      const blogID = this.blog.id;
      await database.claim(blogID, repoId, "docs");
      await database.claim(blogID, repoId, "");
      expect(await database.listBlogsByRepo(repoId)).toEqual([
        { blogID, path: "" },
      ]);

      await database.claim(blogID, otherRepoId, "blog");
      expect(await database.listBlogsByRepo(repoId)).toEqual([]);
      expect(await database.listBlogsByRepo(otherRepoId)).toEqual([
        { blogID, path: "blog" },
      ]);
    });

    it("ignores and removes an entry its site no longer holds", async function () {
      const stale = otherBlog();
      await redis.hSet(database.keys.repo(repoId), stale, "docs");

      await database.claim(this.blog.id, repoId, "docs");

      expect(await database.listBlogsByRepo(repoId)).toEqual([
        { blogID: this.blog.id, path: "docs" },
      ]);
    });

    it("lets only one of two overlapping claims at once through", async function () {
      const a = otherBlog();
      const b = otherBlog();

      const results = await Promise.allSettled([
        database.claim(a, repoId, "docs"),
        database.claim(b, repoId, "docs/blog"),
      ]);

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
      expect(rejected[0].reason.code).toBe("GITHUB_FOLDER_TAKEN");
      expect((await database.listBlogsByRepo(repoId)).length).toBe(1);
    });

    it("leaves no lock behind", async function () {
      await database.claim(this.blog.id, repoId, "docs");
      expect(await redis.exists(database.keys.lock(repoId))).toBe(0);
    });
  });

  describe("release", function () {
    it("frees the folder for another site", async function () {
      const blogID = this.blog.id;
      await database.set(blogID, { owner: "octocat", repo: "blog" });
      await database.claim(blogID, repoId, "docs");
      await database.release(blogID);

      const record = await database.get(blogID);
      expect(record.repo_id).toBe(0);
      expect(record.path).toBe("");
      expect(record.owner).toBe("octocat");
      expect(await database.listBlogsByRepo(repoId)).toEqual([]);

      await database.claim(otherBlog(), repoId, "docs");
    });
  });
});
