describe("git client branches", function () {
  // Sets up a clean test blog (this.blog) for each test,
  // sets the blog's client to git (this.client), then creates
  // a test server with the git client's routes exposed, then
  // cleans everything up when each test has finished.
  require("./setup")();

  const fs = require("fs-extra");
  const http = require("http");
  const url = require("url");
  const folder = require("./setup/folder");

  function waitForSync(ctx, done) {
    const syncUrl = url.format({
      protocol: "http",
      hostname: "127.0.0.1",
      port: ctx.server.port,
      pathname: "/clients/git/syncs-finished/" + ctx.blog.id,
    });

    http.get(syncUrl, function check(res) {
      let response = "";
      res.setEncoding("utf8");
      res.on("data", function (chunk) {
        response += chunk;
      });
      res.on("end", function () {
        if (response !== "true") {
          return http.get(syncUrl, check);
        }
        done();
      });
    });
  }

  it("accepts pushes to master", async function () {
    const ctx = this;
    const path = ctx.fake.path(".txt");
    const content = ctx.fake.file();

    await fs.outputFile(ctx.repoDirectory + path, content);
    await ctx.git.add(".");
    await ctx.git.commit("add file");
    await ctx.git.push();
    await new Promise((resolve) => waitForSync(ctx, resolve));

    expect(await folder.has(ctx.blog.id, path)).toEqual(true);
  });

  it("rejects pushes to non-master branches", async function () {
    const ctx = this;
    const branch = "feature/branch-check";
    const path = ctx.fake.path(".txt");
    const content = ctx.fake.file();

    await ctx.git.checkoutLocalBranch(branch);
    await fs.outputFile(ctx.repoDirectory + path, content);
    await ctx.git.add(".");
    await ctx.git.commit("add file on branch");

    const err = await ctx.git.push("origin", branch).then(
      () => null,
      (error) => error
    );

    expect(err).not.toBeNull();
    expect(String(err)).toContain("only the master branch is allowed");

    expect(await folder.has(ctx.blog.id, path)).toEqual(false);
  });
});
