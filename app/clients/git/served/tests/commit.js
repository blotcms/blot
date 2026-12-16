describe("git store: Blot's own writes", function () {
  // A blog on the git client with a clone, and a memory store per blog
  require("clients/git/tests/setup")({ clone: false, client: true });

  const folder = require("clients/git/tests/setup/folder");
  const write = require("clients/git/write");
  const remove = require("clients/git/remove");
  const database = require("clients/git/database");
  const { manifest } = require("clients/git/store");

  function current(ctx) {
    return manifest.read(ctx.stores[ctx.blog.id]);
  }

  function applied(blogID) {
    return database.getApplied(blogID);
  }

  it("commits a write into the store, which a pull brings to the user", async function () {
    await this.local.writeAndPush("/a.txt", "A");

    const before = await current(this);

    await write(this.blog.id, "/How/about That name.txt", "Hello, world!");

    const after = await current(this);
    const master = after.refs["refs/heads/master"];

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
    const removed = await current(this);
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
    const refused = await this.local.tryPush();
    expect(refused.code).not.toBe(0);

    await this.local.git([
      "pull",
      "--no-rebase",
      "--no-edit",
      "origin",
      "master",
    ]);
    await this.local.push();

    const master = (await current(this)).refs["refs/heads/master"];
    expect(master).toBe(await this.local.head());
    await this.local.expectSynced();
  });

  describe("many files at once", function () {
    const fs = require("fs-extra");
    const os = require("os");
    const join = require("path").join;
    const writeMany = require("clients/git/writeMany");

    beforeEach(function () {
      this.sources = join(os.tmpdir(), "git-write-many-" + Date.now());
    });

    afterEach(function () {
      fs.removeSync(this.sources);
    });

    function onDisk(dir, files) {
      return Object.keys(files).map(function (path, i) {
        const sourcePath = join(dir, String(i));
        fs.outputFileSync(sourcePath, files[path]);
        return { path: path, sourcePath: sourcePath };
      });
    }

    it("writes them all to the folder as one commit, which a pull brings to the user", async function () {
      await this.local.writeAndPush("/posts/a.txt", "A");
      const before = await current(this);

      const files = {
        "/Imported/2024/01-02-first/post.txt": "First",
        "/Imported/2024/01-02-first/image.jpg": Buffer.alloc(
          2 * 1024 * 1024,
          7
        ),
        "/Imported/Pages/about.txt": "About",
        "/posts/b.txt": "B",
      };
      await writeMany(this.blog.id, onDisk(this.sources, files));

      const after = await current(this);
      const master = after.refs["refs/heads/master"];
      expect(after.seq).toBe(before.seq + 1);
      expect(await applied(this.blog.id)).toBe(master);

      for (const path in files)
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
      const before = await current(this);

      for (const bad of ["/Imported/.DS_Store", "/Imported/../x.txt"]) {
        const files = onDisk(this.sources, {
          "/Imported/fine.txt": "Fine",
          [bad]: "Bad",
        });
        const failed = await writeMany(this.blog.id, files).then(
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
      const before = await current(this);

      // A source that is gone, after one that is fine
      const missing = onDisk(this.sources, { "/Imported/fine.txt": "Fine" });
      missing.push({
        path: "/Imported/gone.txt",
        sourcePath: join(this.sources, "gone"),
      });

      let failed = await writeMany(this.blog.id, missing).then(
        () => null,
        (err) => err
      );
      expect(failed && failed.code).toBe("ENOENT");

      // More than the store accepts, in total: 8 bytes over a limit of 6
      const storeCommit = require("clients/git/store/commit");
      const prepare = storeCommit.prepare;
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

    it("refuses a file and a folder at one path, in any case, writing nothing", async function () {
      await this.local.writeAndPush("/a.txt", "A");
      const before = await current(this);

      for (const batch of [
        { "/Imported/a": "File", "/imported/A/b.txt": "Below" },
        { "/Imported/a/b.txt": "Below", "/Imported/a": "File" },
        { "/Imported/Same.txt": "One", "/Imported/same.txt": "Two" },
      ]) {
        const failed = await writeMany(
          this.blog.id,
          onDisk(this.sources, batch)
        ).then(
          () => null,
          (err) => err
        );
        expect(failed && failed.code).toBe("EPATH", Object.keys(batch));
      }

      expect((await current(this)).seq).toBe(before.seq);
      expect(await folder.has(this.blog.id, "/Imported")).toBe(false);
    });

    it("leaves the folder untouched when the commit fails", async function () {
      await this.local.writeAndPush("/a.txt", "A");
      const before = await current(this);

      spyOn(require("clients/git/repo"), "holdRefLock").and.callFake(
        async function () {
          throw Object.assign(new Error("locked"), { code: "ELOCKED" });
        }
      );

      const failed = await writeMany(
        this.blog.id,
        onDisk(this.sources, { "/Imported/one.txt": "One" })
      ).then(
        () => null,
        (err) => err
      );

      expect(failed && failed.code).toBe("ELOCKED");
      expect((await current(this)).seq).toBe(before.seq);
      expect(await folder.has(this.blog.id, "/Imported")).toBe(false);
      expect(await applied(this.blog.id)).toBe(
        before.refs["refs/heads/master"]
      );
    });

    it("leaves the applied commit behind when the folder write fails, so the next sync writes the files", async function () {
      await this.local.writeAndPush("/a.txt", "A");
      const before = await current(this);

      const storage = require("storage/folder");
      const writeFrom = storage.writeFrom;
      let calls = 0;
      const spy = spyOn(storage, "writeFrom").and.callFake(function () {
        if (++calls === 2) return Promise.reject(new Error("disk full"));
        return writeFrom.apply(storage, arguments);
      });

      const failed = await writeMany(
        this.blog.id,
        onDisk(this.sources, {
          "/Imported/one.txt": "One",
          "/Imported/two.txt": "Two",
          "/Imported/three.txt": "Three",
        })
      ).then(
        () => null,
        (err) => err
      );
      expect(failed && failed.message).toBe("disk full");

      const after = await current(this);
      expect(after.seq).toBe(before.seq + 1);
      expect(await applied(this.blog.id)).toBe(
        before.refs["refs/heads/master"]
      );
      expect(await folder.has(this.blog.id, "/Imported/two.txt")).toBe(false);

      spy.and.callFake(function () {
        return writeFrom.apply(storage, arguments);
      });
      await require("clients/git/sync")(this.blog.id, this.blog.handle);

      expect(await applied(this.blog.id)).toBe(after.refs["refs/heads/master"]);
      await this.local.pull();
      await this.local.expectSynced();
    });

    it("agrees with the repository when a push lands while the folder is written", async function () {
      await this.local.writeAndPush("/a.txt", "A");
      const blogID = this.blog.id;
      const local = this.local;

      const storage = require("storage/folder");
      const writeFrom = storage.writeFrom;
      let pushed = null;
      spyOn(storage, "writeFrom").and.callFake(async function () {
        if (!pushed) {
          // The person pulls Blot's commit, changes an imported file and
          // pushes, while the import still holds the sync lock
          await local.pull();
          await local.commitFiles({ "/Imported/one.txt": "From the person" });
          pushed = await local.tryPush();
        }
        return writeFrom.apply(storage, arguments);
      });

      const files = onDisk(this.sources, {
        "/Imported/one.txt": "One",
        "/Imported/two.txt": "Two",
      });

      // As the importer does: inside the blog's sync lock
      await require("sync")(blogID, async function () {
        await writeMany(blogID, files);
      });
      expect(pushed && pushed.code).toBe(0);

      // The push's follow-up sync, which waited for the lock
      await require("clients/git/sync")(blogID, this.blog.handle);

      expect((await folder.read(blogID, "/Imported/one.txt")).toString()).toBe(
        "From the person"
      );
      expect((await folder.read(blogID, "/Imported/two.txt")).toString()).toBe(
        "Two"
      );
      expect(await applied(blogID)).toBe(await local.head());
      await local.expectSynced();
    });
  });

  it("refuses a write when the store has no copy, and leaves the folder alone", async function () {
    await this.local.writeAndPush("/a.txt", "A");

    this.stores[this.blog.id] =
      require("clients/git/store").createMemoryStore();
    require("clients/git/served/context")._reset();

    const failed = await write(this.blog.id, "/new.txt", "New").then(
      () => null,
      (err) => err
    );

    expect(failed).not.toBe(null);
    expect(await folder.has(this.blog.id, "/new.txt")).toBe(false);
  });
});
