describe("update", function () {
  const { promisify } = require("util");
  const sync = require("../index");
  const storage = require("../../storage/folder");

  const redis = require("../../models/client");
  const entryKey = require("../../models/entry/key").entry;
  const titlify = require("../../build/prepare/titlify");

  // Each spec runs two to four syncs, about a quarter of a second in all, and
  // "detects a large number of renamed files" builds 20 entries in 2 seconds.
  // A CI runner whose lanes are starved (its test processes take 7-10 seconds
  // to start, not 2, and log Redis connection timeouts as they do) takes 1-2
  // seconds a build, which put them past Jasmine's 5 second default. The
  // timed-out spec's syncs then ran on against its removed blog, failing
  // later specs with "Cannot sync blog" and "No entry exists".
  global.test.timeout(30 * 1000);

  it("detects a renamed file across multiple syncs", function (done) {
    const path = this.fake.path(".txt");
    const newPath = this.fake.path(".txt");
    const content = this.fake.file();

    const ctx = this;

    ctx.writeAndSync(path, content, function (err) {
      if (err) return done.fail(err);
      ctx.writeAndSync(newPath, content, function (err) {
        if (err) return done.fail(err);
        ctx.removeAndSync(path, function (err) {
          if (err) return done.fail(err);
          ctx.checkRename(path, newPath, done);
        });
      });
    });
  });

  it("ignores a renamed file if it is empty", function (done) {
    const path = this.fake.path(".txt");
    let newPath = this.fake.path(".txt");
    const content = "";

    // An empty file is paired with a deleted one by title, which comes
    // from its name: a file moved to another folder under the same name
    // is a rename. Two fake paths share a name about once in 500 runs.
    while (titlify(newPath) === titlify(path)) newPath = this.fake.path(".txt");

    const ctx = this;

    ctx.writeAndSync(path, content, function (err) {
      if (err) return done.fail(err);
      ctx.writeAndSync(newPath, content, function (err) {
        if (err) return done.fail(err);
        ctx.removeAndSync(path, function (err) {
          if (err) return done.fail(err);
          ctx.checkEntry({ path, deleted: true }, function (err, entry) {
            if (err) return done.fail(err);
            ctx.checkEntry(
              { path: newPath, deleted: false },
              function (err, newPathEntry) {
                if (err) return done.fail(err);

                expect(newPathEntry.guid).not.toBe(entry.guid);
                expect(newPathEntry.created).not.toBe(entry.created);
                done();
              }
            );
          });
        });
      });
    });
  });

  it("does not reset the created date for published drafts", function (done) {
    const path = "/Drafts/Example.txt";
    const newPath = "/Example.txt";
    const content = "Hello, world";

    const ctx = this;

    ctx.writeAndSync(path, content, function (err) {
      if (err) return done.fail(err);
      ctx.writeAndSync(newPath, content, function (err) {
        if (err) return done.fail(err);
        ctx.removeAndSync(path, function (err) {
          if (err) return done.fail(err);
          ctx.checkEntry({ path, deleted: true }, function (err, entry) {
            if (err) return done.fail(err);
            ctx.checkEntry(
              { path: newPath, deleted: false },
              function (err, newPathEntry) {
                if (err) return done.fail(err);

                expect(newPathEntry.guid).not.toBe(entry.guid);
                expect(newPathEntry.created).not.toBe(entry.created);
                done();
              }
            );
          });
        });
      });
    });
  });

  it("detects a large number of renamed files", async function () {
    const items = [];
    const ctx = this;
    const usedPaths = new Set();
    const checkRename = promisify(ctx.checkRename);

    function uniquePath(ext) {
      let path;

      do {
        path = ctx.fake.path(ext);
      } while (usedPaths.has(path));

      usedPaths.add(path);

      return path;
    }

    // Create 100 fake files
    for (let i = 0; i < 10; i++)
      items.push({
        oldPath: uniquePath(".txt"),
        newPath: uniquePath(".txt"),
        content: this.fake.file({ title: i + "-" + Date.now() }),
      });

    // Write initial files
    await sync(ctx.blog.id, async function (folder) {
      for (const item of items) {
        await storage.write(ctx.blog.id, item.oldPath, item.content);
        await folder.update(item.oldPath);
      }
    });

    // Move files
    await sync(ctx.blog.id, async function (folder) {
      for (const item of items) {
        await storage.move(ctx.blog.id, item.oldPath, item.newPath);
        // The old path no longer exists, so its update may fail
        await folder.update(item.oldPath).catch(() => null);
        await folder.update(item.newPath);
      }
    });

    await Promise.all(
      items.map((item) => checkRename(item.oldPath, item.newPath))
    );
  });

  it("skips missing deleted-entry records while detecting renames", async function () {
    const ctx = this;
    const blogID = ctx.blog.id;
    const writeAndSync = promisify(ctx.writeAndSync);
    const checkEntry = promisify(ctx.checkEntry);
    const checkRename = promisify(ctx.checkRename);

    const path = ctx.fake.path(".txt");
    const newPath = ctx.fake.path(".txt");
    const ghostPath = ctx.fake.path(".txt");
    const ghostNewPath = ctx.fake.path(".txt");

    // Unique titles avoid a permalink collision between these two entries,
    // which would otherwise get a "-2" suffix and break checkRename's
    // exact permalink-reuse assertion.
    const content = ctx.fake.file({ title: ctx.fake.random.uuid() });
    const ghostContent = ctx.fake.file({ title: ctx.fake.random.uuid() });

    await writeAndSync(path, content);
    await writeAndSync(newPath, content);
    await writeAndSync(ghostPath, ghostContent);
    await writeAndSync(ghostNewPath, ghostContent);

    await sync(blogID, async function (folder) {
      await storage.remove(blogID, path);
      await folder.update(path);

      await storage.remove(blogID, ghostPath);
      await folder.update(ghostPath);

      const ghostEntry = await checkEntry({ path: ghostPath, deleted: true });

      await redis.del(entryKey(blogID, ghostPath));

      const deletedListKey = "blog:" + blogID + ":deleted";
      const score = await redis.zScore(deletedListKey, ghostEntry.id);
      expect(score).not.toBeNull();
    });

    await checkRename(path, newPath);

    const ignored = await checkEntry({ path: ghostPath, ignored: true });
    expect(ignored).toBeFalsy();

    await checkEntry({ path: ghostNewPath, deleted: false });
  });

  it("carries the same-day creation time through a rename when metadata specifies a date-only value", function (testDone) {
    const moment = require("moment");
    const path = this.fake.path(".txt");
    const newPath = this.fake.path(".txt");
    // Date-only metadata matching today has no time-of-day. The file is
    // about to be created and immediately renamed, both within today, so
    // once the rename is detected the resulting entry's dateStamp should
    // pick up the entry's real creation time rather than staying at
    // midnight (see build/prepare/dateStamp and sync/renames.js).
    const dateOnly = moment.utc().format("M/D/YYYY");
    const content = "Date: " + dateOnly + "\n\n" + this.fake.file();
    const ctx = this;
    const blogID = this.blog.id;

    sync(blogID, async function (folder) {
      await storage.write(blogID, path, content);
      await folder.update(path);
      await storage.move(blogID, path, newPath);
      await folder.update(path);
      await folder.update(newPath);
    }).then(function () {
      ctx.checkEntry({ path: newPath, deleted: false }, function (err, entry) {
        if (err) return testDone.fail(err);

        expect(moment.utc(entry.dateStamp).format("YYYY-MM-DD HH:mm")).toEqual(
          moment.utc(entry.created).format("YYYY-MM-DD HH:mm")
        );

        testDone();
      });
    }, testDone.fail);
  });

  it("detects a renamed file", function (testDone) {
    const path = this.fake.path(".txt");
    const newPath = this.fake.path(".txt");
    const content = this.fake.file();
    const checkRename = this.checkRename;
    const blogID = this.blog.id;

    sync(blogID, async function (folder) {
      await storage.write(blogID, path, content);
      await folder.update(path);
      await storage.move(blogID, path, newPath);
      await folder.update(path);
      await folder.update(newPath);
    }).then(function () {
      checkRename(path, newPath, testDone);
    }, testDone.fail);
  });

  describe("in a long sync", function () {
    const renames = require("../renames");
    const Entry = require("../../models/entry");
    const MINUTE = 60 * 1000;

    // Writes entries as a sync that began minutes ago would have left them:
    // each old path deleted and each new path created, all older than the
    // 30 second window
    async function leave(blogID, moves) {
      const then = Date.now() - 5 * MINUTE;

      for (const move of moves) {
        const base = {
          url: "",
          permalink: "",
          title: move.title,
          titleTag: "",
          body: "",
          summary: "",
          teaser: "",
          teaserBody: "",
          more: false,
          html: "",
          slug: "",
          tags: [],
          thumbnail: {},
          draft: false,
          menu: false,
          page: false,
          deleted: false,
          scheduled: false,
          size: move.size,
          dateStamp: then,
          created: then,
          updated: then,
        };

        await Entry.set(
          blogID,
          move.oldPath,
          Object.assign(
            {
              guid: "guid-" + move.oldPath,
              id: move.oldPath,
              path: move.oldPath,
              name: move.oldPath.slice(1),
            },
            base
          )
        );
        await Entry.set(blogID, move.oldPath, { deleted: true });
        await redis.zAdd("blog:" + blogID + ":deleted", {
          score: then,
          value: move.oldPath,
        });
        await Entry.set(
          blogID,
          move.newPath,
          Object.assign(
            {
              guid: "guid-" + move.newPath,
              id: move.newPath,
              path: move.newPath,
              name: move.newPath.slice(1),
            },
            base
          )
        );
      }
    }

    it("pairs moves made long before the sync ended", async function () {
      const blogID = this.blog.id;
      const moves = [1, 2, 3].map(function (n) {
        return {
          oldPath: "/old-" + n + ".txt",
          newPath: "/new-" + n + ".txt",
          title: "Title " + n,
          size: 100 + n,
        };
      });

      await leave(blogID, moves);
      await renames(blogID, { startedAt: Date.now() - 10 * MINUTE });

      for (const move of moves) {
        const entry = await Entry.get(blogID, move.newPath);
        expect(entry.guid).toBe("guid-" + move.oldPath);
      }
    });

    it("does not pair an unrelated file of the same size", async function () {
      const blogID = this.blog.id;

      await leave(blogID, [
        {
          oldPath: "/old.txt",
          newPath: "/different.txt",
          title: "Old title",
          size: 100,
        },
      ]);
      await Entry.set(blogID, "/different.txt", { title: "Another title" });
      await renames(blogID, { startedAt: Date.now() - 10 * MINUTE });

      const entry = await Entry.get(blogID, "/different.txt");
      expect(entry.guid).toBe("guid-/different.txt");
    });
  });

  // Set up a test blog before each test
  global.test.blog();

  // Expose methods for creating fake files, paths, etc.
  beforeEach(function () {
    this.fake = global.test.fake;
  });

  // helper functions
  beforeEach(function () {
    const blog = this.blog;
    const checkEntry = global.test.CheckEntry(blog.id);
    this.checkEntry = checkEntry;

    this.checkRename = function (oldPath, newPath, callback) {
      checkEntry(
        { path: oldPath, deleted: true, guid: "" },
        function (err, entry) {
          if (err) return callback(err);

          checkEntry(
            {
              path: newPath,
              url: entry.permalink,
              created: entry.created,
              deleted: false,
            },
            function (err) {
              if (err) return callback(err);
              callback();
            }
          );
        }
      );
    };

    this.removeAndSync = function (path, callback) {
      sync(blog.id, async function (folder) {
        await storage.remove(blog.id, path);
        await folder.update(path);
      }).then(function () {
        checkEntry({ path: path, deleted: true }, callback);
      }, callback);
    };
    this.writeAndSync = function (path, contents, callback) {
      sync(blog.id, async function (folder) {
        await storage.write(blog.id, path, contents);
        await folder.update(path);
      }).then(function () {
        checkEntry({ path: path, deleted: false }, callback);
      }, callback);
    };
  });
});
