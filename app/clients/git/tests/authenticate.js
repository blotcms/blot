describe("git client authenticate", function () {
  // Sets up a clean test blog (this.blog) for each test,
  // sets the blog's client to git (this.client), then creates
  // a test server with the git client's routes exposed, then
  // cleans everything up when each test has finished.
  require("./setup")({
    clone: false, // dont clone repo into tmp dir
  });

  const fs = require("fs-extra");
  const Git = require("./setup/git");
  const http = require("http");
  const url = require("url");
  const Blog = require("../../../models/blog");
  const User = require("../../../models/user");
  const createRepository = require("../create");

  let otherBlog;
  let otherUser;

  afterEach(async function () {
    try {
      if (otherBlog) await Blog.remove(otherBlog.id);
      if (otherUser) await User.remove(otherUser.uid);
    } finally {
      otherBlog = null;
      otherUser = null;
    }
  });

  function requestGitEndpoint(context, options, done) {
    const repo = require("../repo");
    const handleSpy = spyOn(repo, "handleSmartHttp").and.callThrough();
    const requestOptions = {
      hostname: "127.0.0.1",
      port: context.server.port,
      path: options.path,
      method: options.method,
    };

    if (options.withCredentials) {
      requestOptions.auth = url.parse(context.repoUrl).auth;
    }

    const req = http.request(requestOptions, function (res) {
      res.resume();
      res.on("end", function () {
        expect(res.statusCode).toBe(options.status, options.path);
        if (options.handled) {
          expect(handleSpy).toHaveBeenCalled();
        } else {
          expect(handleSpy).not.toHaveBeenCalled();
        }
        done();
      });
    });

    req.on("error", done.fail);
    req.end();
  }

  it("rejects unauthenticated canonical Git endpoints before Pushover", function (done) {
    const repo = require("../repo");
    const handle = this.blog.handle;
    const handleSpy = spyOn(repo, "handleSmartHttp").and.callThrough();
    const paths = [
      "/clients/git/end/" + handle + ".git/info/refs?service=git-upload-pack",
      "/clients/git/end/" + handle + ".git/git-receive-pack",
    ];

    function next() {
      const path = paths.shift();
      if (!path) {
        expect(handleSpy).not.toHaveBeenCalled();
        return done();
      }

      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: this.server.port,
          path: path,
        },
        function (res) {
          res.resume();
          res.on(
            "end",
            function () {
              expect(res.statusCode).toBe(401, path);
              next.call(this);
            }.bind(this)
          );
        }.bind(this)
      );

      req.on("error", done.fail);
      req.end();
    }

    next.call(this);
  });

  it("rejects another scheme and malformed Basic credentials", async function () {
    const repo = require("../repo");
    const handleSpy = spyOn(repo, "handleSmartHttp").and.callThrough();
    const path =
      "/clients/git/end/" +
      this.blog.handle +
      ".git/info/refs?service=git-upload-pack";
    const headers = [
      "Bearer " + url.parse(this.repoUrl).auth,
      "Basic !!!not-base64!!!",
      "Basic " + Buffer.from("no-colon").toString("base64"),
      "Basic",
    ];

    for (const authorization of headers) {
      const status = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: this.server.port,
            path,
            headers: { authorization },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode));
          }
        );
        req.on("error", reject);
        req.end();
      });

      expect(status).toBe(401, authorization);
    }

    expect(handleSpy).not.toHaveBeenCalled();
  });

  [
    ["rejects an unsupported method during authentication", false, 401, false],
    ["answers an authenticated unsupported method", true, 405, true],
  ].forEach(function (testCase) {
    it(testCase[0], function (done) {
      requestGitEndpoint(
        this,
        {
          path: "/clients/git/end/" + this.blog.handle + ".git/info/refs",
          method: "DELETE",
          withCredentials: testCase[1],
          status: testCase[2],
          handled: testCase[3],
        },
        done
      );
    });
  });

  it("allows a user with good credentials to clone a repo", async function () {
    const tmp = this.tmp;
    const handle = this.blog.handle;

    await Git(tmp).silent(true).clone(this.repoUrl);

    // Verify that there actually is a new repo on the user's file system
    expect(fs.readdirSync(tmp)).toEqual([handle]);
    expect(fs.readdirSync(tmp + "/" + handle)).toEqual([".git"]);
  });

  it("prevents a user with good credentials from accessing someone else's repo", async function () {
    let repoUrl = this.repoUrl;
    const tmp = this.tmp;

    const passwordHash = await User.hashPassword("other-users-password");
    otherUser = await User.create(
      "other-git-user@example.com",
      passwordHash,
      {},
      {}
    );
    otherBlog = await Blog.create(otherUser.uid, { handle: "othergitrepo" });
    await createRepository(otherBlog);

    repoUrl = url.parse(repoUrl);
    repoUrl.pathname = repoUrl.pathname
      .split(this.blog.handle)
      .join(otherBlog.handle);
    repoUrl = url.format(repoUrl);

    const err = await Git(tmp)
      .silent(true)
      .clone(repoUrl)
      .then(
        () => null,
        (error) => error
      );

    expect(err).not.toBe(null);
    expect(err && err.message).toContain("401 Unauthorized");
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it("prevents a user with invalid credentials from accessing someone else's repo", async function () {
    const tmp = this.tmp;
    let repoUrl = this.repoUrl;

    repoUrl = url.parse(repoUrl);
    repoUrl.auth = "not_you:not_your_password";
    repoUrl = url.format(repoUrl);

    const err = await Git(tmp)
      .silent(true)
      .clone(repoUrl)
      .then(
        () => null,
        (error) => error
      );

    expect(err.message).toContain("401 Unauthorized");
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it("prevents a user with an expired token from accessing their repo", async function () {
    const tmp = this.tmp;
    const repoUrl = this.repoUrl;

    // Now the repoUrl, which contains the token, should be invalid
    await require("../database").refreshToken(this.blog.owner);

    const err = await Git(tmp)
      .silent(true)
      .clone(repoUrl)
      .then(
        () => null,
        (error) => error
      );

    expect(err.message).toContain("401 Unauthorized");
    expect(fs.readdirSync(tmp)).toEqual([]);
  });
});
