describe("github getFolderUrl", function () {
  const database = require("clients/github/database");
  const getFolderUrl = require("clients/github/getFolderUrl");

  global.test.blog();

  afterEach(async function () {
    await database.drop(this.blog.id);
  });

  it("is null before a repository is chosen", async function () {
    expect(await getFolderUrl(this.blog.id)).toBe(null);
  });

  it("names the folder on the default branch", async function () {
    await database.set(this.blog.id, {
      owner: "octocat",
      repo: "blog",
      repo_id: 1e6 + Math.floor(Math.random() * 1e9),
      branch: "main",
      path: "docs/my posts",
    });
    expect(await getFolderUrl(this.blog.id)).toBe(
      "https://github.com/octocat/blog/tree/main/docs/my%20posts"
    );
  });

  it("names the branch for the whole repository", async function () {
    await database.set(this.blog.id, {
      owner: "octocat",
      repo: "blog",
      repo_id: 1e6 + Math.floor(Math.random() * 1e9),
      branch: "trunk",
    });
    expect(await getFolderUrl(this.blog.id)).toBe(
      "https://github.com/octocat/blog/tree/trunk"
    );
  });
});
