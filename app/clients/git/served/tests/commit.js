describe("git store: Blot's own writes", function () {
  // A blog on the git client with a clone, and a memory store per blog
  require("clients/git/tests/setup")({ clone: false, client: true });

  var folder = require("clients/git/tests/setup/folder");
  var write = require("clients/git/write");
  var remove = require("clients/git/remove");
  var database = require("clients/git/database");
  var { manifest } = require("clients/git/store");

  function current(ctx) {
    return manifest.read(ctx.stores[ctx.blog.id]);
  }

  function applied(blogID) {
    return database.getApplied(blogID);
  }

  it("commits a write into the store, which a pull brings to the user", async function () {
    await this.local.writeAndPush("/a.txt", "A");

    var before = await current(this);

    await write(this.blog.id, "/How/about That name.txt", "Hello, world!");

    var after = await current(this);
    var master = after.refs["refs/heads/master"];

    expect(after.seq).toBeGreaterThan(before.seq);
    expect(master).not.toBe(before.refs["refs/heads/master"]);
    expect(
      (await folder.read(this.blog.id, "/How/about That name.txt")).toString()
    ).toBe("Hello, world!");
    expect(await applied(this.blog.id)).toBe(master);

    await this.local.pull();
    expect((await this.local.read("/How/about That name.txt")).toString()).toBe(
      "Hello, world!"
    );
    expect(await this.local.head()).toBe(master);
    await this.local.expectSynced();
  });

  it("removes a file, and makes no commit for a write that changes nothing", async function () {
    await this.local.writeAndPush("/a.txt", "A");
    await this.local.writeAndPush("/b.txt", "B");

    await remove(this.blog.id, "/b.txt");
    var removed = await current(this);
    expect(await folder.has(this.blog.id, "/b.txt")).toBe(false);

    await write(this.blog.id, "/a.txt", "A");
    expect((await current(this)).seq).toBe(removed.seq);

    await this.local.pull();
    await this.local.expectSynced();
  });

  it("takes a user's push after Blot's write, once the user has pulled", async function () {
    await this.local.writeAndPush("/a.txt", "A");

    await write(this.blog.id, "/from-blot.txt", "Blot");

    await this.local.commitFiles({ "/from-user.txt": "User" });
    var refused = await this.local.tryPush();
    expect(refused.code).not.toBe(0);

    await this.local.git([
      "pull",
      "--no-rebase",
      "--no-edit",
      "origin",
      "master",
    ]);
    await this.local.push();

    var master = (await current(this)).refs["refs/heads/master"];
    expect(master).toBe(await this.local.head());
    await this.local.expectSynced();
  });

  describe("many files at once", function () {
    var fs = require("fs-extra");
    var os = require("os");
    var join = require("path").join;
    var writeMany = require("clients/git/writeMany");

    beforeEach(function () {
      this.sources = join(os.tmpdir(), "git-write-many-" + Date.now());
    });

    afterEach(function () {
      fs.removeSync(this.sources);
    });

    function onDisk(dir, files) {
      return Object.keys(files).map(function (path, i) {
        var sourcePath = join(dir, String(i));
        fs.outputFileSync(sourcePath, files[path]);
        return { path: path, sourcePath: sourcePath };
      });
    }

    it("writes them all to the folder as one commit, which a pull brings to the user", async function () {
      await this.local.writeAndPush("/posts/a.txt", "A");
      var before = await current(this);

      var files = {
        "/Imported/2024/01-02-first/post.txt": "First",
        "/Imported/2024/01-02-first/image.jpg": Buffer.alloc(
          2 * 1024 * 1024,
          7
        ),
        "/Imported/Pages/about.txt": "About",
        "/posts/b.txt": "B",
      };
      await writeMany(this.blog.id, onDisk(this.sources, files));

      var after = await current(this);
      var master = after.refs["refs/heads/master"];
      expect(after.seq).toBe(before.seq + 1);
      expect(await applied(this.blog.id)).toBe(master);

      for (var path in files)
        expect(
          (await folder.read(this.blog.id, path)).equals(
            Buffer.from(files[path])
          )
        ).toBe(true, path);

      await this.local.pull();
      // One commit, on top of the push
      expect(await this.local.head()).toBe(master);
      expect((await this.local.git(["rev-parse", "HEAD^"])).stdout.trim()).toBe(
        before.refs["refs/heads/master"]
      );
      expect(
        (await this.local.git(["log", "-1", "--format=%s"])).stdout.trim()
      ).toBe("Updated 4 files");
      expect(
        (await this.local.read("/Imported/Pages/about.txt")).toString()
      ).toBe("About");
      await this.local.expectSynced();

      // The same files again change nothing
      await writeMany(this.blog.id, onDisk(this.sources, files));
      expect((await current(this)).seq).toBe(after.seq);
    });

    it("refuses them all, touching nothing, when one is a file the client ignores or a path it refuses", async function () {
      await this.local.writeAndPush("/a.txt", "A");
      var before = await current(this);

      for (var bad of ["/Imported/.DS_Store", "/Imported/../x.txt"]) {
        var files = onDisk(this.sources, {
          "/Imported/fine.txt": "Fine",
          [bad]: "Bad",
        });
        var failed = await writeMany(this.blog.id, files).then(
          () => null,
          (err) => err
        );
        expect(failed).not.toBe(null, bad);
      }

      expect((await current(this)).seq).toBe(before.seq);
      expect(await folder.has(this.blog.id, "/Imported/fine.txt")).toBe(false);
    });

    it("leaves the folder untouched when a file cannot be prepared", async function () {
      await this.local.writeAndPush("/a.txt", "A");
      var before = await current(this);

      // A source that is gone, after one that is fine
      var missing = onDisk(this.sources, { "/Imported/fine.txt": "Fine" });
      missing.push({
        path: "/Imported/gone.txt",
        sourcePath: join(this.sources, "gone"),
      });

      var failed = await writeMany(this.blog.id, missing).then(
        () => null,
        (err) => err
      );
      expect(failed && failed.code).toBe("ENOENT");

      // More than the store accepts, in total: 8 bytes over a limit of 6
      var storeCommit = require("clients/git/store/commit");
      var prepare = storeCommit.prepare;
      spyOn(storeCommit, "prepare").and.callFake(function (options) {
        return prepare(Object.assign({}, options, { limit: 6 }));
      });
      failed = await writeMany(
        this.blog.id,
        onDisk(this.sources, {
          "/Imported/fine.txt": "Fine",
          "/Imported/also.txt": "Also",
        })
      ).then(
        () => null,
        (err) => err
      );
      expect(failed && failed.name).toBe("TooLargeError");

      expect((await current(this)).seq).toBe(before.seq);
      expect(await folder.has(this.blog.id, "/Imported")).toBe(false);
    });
  });

  it("refuses a write when the store has no copy, and leaves the folder alone", async function () {
    await this.local.writeAndPush("/a.txt", "A");

    this.stores[this.blog.id] =
      require("clients/git/store").createMemoryStore();
    require("clients/git/served/context")._reset();

    var failed = await write(this.blog.id, "/new.txt", "New").then(
      () => null,
      (err) => err
    );

    expect(failed).not.toBe(null);
    expect(await folder.has(this.blog.id, "/new.txt")).toBe(false);
  });
});
