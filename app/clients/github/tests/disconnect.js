describe("github disconnect", function () {
  const database = require("clients/github/database");
  const hashes = require("clients/github/util/hashes");
  const disconnect = require("clients/github/disconnect");
  const Blog = require("models/blog");
  const redis = require("models/client");

  global.test.blog();

  let repoId;

  beforeEach(function () {
    repoId = 1e6 + Math.floor(Math.random() * 1e9);
  });

  afterEach(async function () {
    await database.drop(this.blog.id);
    await redis.del(database.keys.repo(repoId));
  });

  it("drops the record, its claim and its indexes and clears the client", async function () {
    const drop = spyOn(hashes, "drop").and.callThrough();
    await database.claim(this.blog.id, repoId, "docs");
    await database.set(this.blog.id, {
      installation_id: repoId,
      github_user_id: repoId,
      user_token: "ut",
      repo_id: repoId,
      path: "docs",
    });
    await Blog.set(this.blog.id, { client: "github" });

    await disconnect(this.blog.id);

    expect(await database.get(this.blog.id)).toBeNull();
    expect(await database.listBlogsByRepo(repoId)).toEqual([]);
    expect(await database.listBlogsByInstallation(repoId)).toEqual([]);
    expect(await database.listBlogsByUser(repoId)).toEqual([]);
    expect(drop).toHaveBeenCalledWith(this.blog.id);
    const blog = await Blog.get({ id: this.blog.id });
    expect(blog.client).toBe("");
  });

  it("works with no record", async function () {
    await disconnect(this.blog.id);
    expect(await database.get(this.blog.id)).toBeNull();
  });
});
