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

  it("accepts pushes to master", function (done) {
    const ctx = this;
    const path = ctx.fake.path(".txt");
    const content = ctx.fake.file();

    fs.outputFile(ctx.repoDirectory + path, content, function (err) {
      if (err) return done.fail(err);

      ctx.git.add(".", function (err) {
        if (err) return done.fail(err);

        ctx.git.commit("add file", function (err) {
          if (err) return done.fail(err);

          ctx.git.push(function (err) {
            if (err) return done.fail(err);

            waitForSync(ctx, function () {
              folder.has(ctx.blog.id, path).then(function (exists) {
                expect(exists).toEqual(true);
                done();
              });
            });
          });
        });
      });
    });
  });

  it("rejects pushes to non-master branches", function (done) {
    const ctx = this;
    const branch = "feature/branch-check";
    const path = ctx.fake.path(".txt");
    const content = ctx.fake.file();

    ctx.git.checkoutLocalBranch(branch, function (err) {
      if (err) return done.fail(err);

      fs.outputFile(ctx.repoDirectory + path, content, function (err) {
        if (err) return done.fail(err);

        ctx.git.add(".", function (err) {
          if (err) return done.fail(err);

          ctx.git.commit("add file on branch", function (err) {
            if (err) return done.fail(err);

            ctx.git.push("origin", branch, function (err) {
              expect(err).not.toBeNull();
              expect(String(err)).toContain(
                "only the master branch is allowed"
              );

              folder.has(ctx.blog.id, path).then(function (exists) {
                expect(exists).toEqual(false);
                done();
              });
            });
          });
        });
      });
    });
  });
});
