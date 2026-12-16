describe("git client create", function () {
  // Sets up a clean test blog (this.blog) for each test,
  // sets the blog's client to git (this.client), then creates
  // a test server with the git client's routes exposed, then
  // cleans everything up when each test has finished.
  require("./setup")({
    setClientToGit: false,
    clone: false,
  });

  const fs = require("fs-extra");
  const Express = require("express");
  const promisify = require("util").promisify;
  const Blog = require("models/blog");
  const repo = require("clients/git/repo");
  const create = require("clients/git/create");
  const disconnect = require("clients/git/disconnect");
  const Git = require("./setup/git");
  const folder = require("./setup/folder");
  const setClientToGit = require("./setup/setClientToGit");
  const inStore = repo.exists;

  // this prevents an existing repository from being clobbered
  it("should fail when the client has already been initialized", async function () {
    const blog = this.blog;

    await create(blog);

    const err = await create(blog).then(
      () => null,
      (err) => err
    );

    expect(err.code).toEqual("EEXIST");
    expect(await inStore(blog.id)).toBe(true);
    expect(await folder.has(blog.id, "/.git")).toBe(false);
  });

  it("refuses to set up a repository over the one the blog has", async function () {
    const blog = this.blog;
    const messages = [];

    await create(blog);

    let server = Express()
      .use(function (req, res, next) {
        req.blog = blog;
        req.body = {};
        res.message = function (url, message) {
          messages.push(message);
          res.sendStatus(200);
        };
        next();
      })
      .use(require("clients/git/routes").dashboard);

    await new Promise(function (resolve) {
      server = server.listen(0, resolve);
    });

    await fetch("http://127.0.0.1:" + server.address().port + "/create", {
      method: "POST",
    });

    await new Promise(function (resolve) {
      server.close(resolve);
    });

    const latest = await Blog.get({ id: blog.id });

    expect(messages.length).toBe(1);
    expect(latest.client).not.toBe("git");
    expect(await inStore(blog.id)).toBe(true);
  });

  // this prevents an existing bare repo from being clobbered
  // this simulates a user connecting the git client, disconnecting
  // then connecting again..
  it("should not fail when disconnect is called in between", async function () {
    const blog = this.blog;

    await create(blog);
    await disconnect(blog.id);
    await create(blog);
  });

  it("should fail when there is a repo with an origin in the blog's folder", async function () {
    const blog = this.blog;

    await folder.write(blog.id, "/.git/HEAD", "ref: refs/heads/master\n");
    await folder.write(
      blog.id,
      "/.git/config",
      '[remote "origin"]\n\turl = http://git.com/foo.git\n'
    );

    const err = await create(blog).then(
      () => null,
      (err) => err
    );

    expect(err).toEqual(jasmine.any(Error));
    expect(await inStore(blog.id)).toBe(false);
    // It isn't one this create made
    expect(await folder.has(blog.id, "/.git/config")).toBe(true);
  });

  it("preserves existing files and folders", async function () {
    const blog = this.blog;
    const clonedDir = this.tmp + "/" + this.blog.handle;

    await folder.write(blog.id, "/first.txt", "Hello");
    await folder.write(blog.id, "/Sub Folder/second.txt", "World");
    await folder.write(blog.id, "/third", "!");

    const repoUrl = await promisify(setClientToGit)(
      this.user,
      blog,
      this.server.port
    );
    await Git(this.tmp).silent(true).clone(repoUrl);

    // Blot's copy of the blog folder
    expect(await folder.names(blog.id, "/")).toEqual([
      "Sub Folder",
      "first.txt",
      "third",
    ]);
    expect(await folder.names(blog.id, "/Sub Folder")).toEqual(["second.txt"]);

    // The clone
    expect(fs.readdirSync(clonedDir).sort()).toEqual([
      ".git",
      "Sub Folder",
      "first.txt",
      "third",
    ]);
    expect(fs.readdirSync(clonedDir + "/Sub Folder")).toEqual(["second.txt"]);
  });

  // A placeholder is an empty file standing in for a file Blot could not
  // download, so it isn't added. A file which really is empty is.
  it("adds empty files to the repository, but not placeholders", async function () {
    const blog = this.blog;
    const clonedDir = this.tmp + "/" + this.blog.handle;

    await folder.write(blog.id, "/post.txt", "Hello");
    await folder.write(blog.id, "/empty.txt", "");
    await require("storage/folder").writePlaceholder(
      blog.id,
      "/placeholder.pdf",
      {
        code: "SYNC_TOO_LARGE",
        size: 200000000,
        limit: 100000000,
      }
    );

    const repoUrl = await promisify(setClientToGit)(
      this.user,
      blog,
      this.server.port
    );
    await Git(this.tmp).silent(true).clone(repoUrl);

    expect(fs.readdirSync(clonedDir).sort()).toEqual([
      ".git",
      "empty.txt",
      "post.txt",
    ]);
    // The placeholder stays in the blog folder
    expect(await folder.has(blog.id, "/placeholder.pdf")).toBe(true);
  });

  it("skips files ignored by an existing .gitignore", async function () {
    const blog = this.blog;
    const clonedDir = this.tmp + "/" + this.blog.handle;

    await folder.write(blog.id, "/.gitignore", ".verification/\n");
    await folder.write(blog.id, "/post.txt", "Hello");
    await folder.write(blog.id, "/.verification/agent.jsonl", "notes");

    const repoUrl = await promisify(setClientToGit)(
      this.user,
      blog,
      this.server.port
    );
    await Git(this.tmp).silent(true).clone(repoUrl);

    expect(await folder.names(blog.id, "/")).toEqual([
      ".gitignore",
      ".verification",
      "post.txt",
    ]);
    expect(await folder.has(blog.id, "/.verification/agent.jsonl")).toBe(true);

    expect(fs.readdirSync(clonedDir).sort()).toEqual([
      ".git",
      ".gitignore",
      "post.txt",
    ]);
    expect(fs.existsSync(clonedDir + "/.verification")).toBe(false);
  });
});
