describe("sync/fix/entry-ghosts", function () {
  const storage = require("../../../storage/folder");
  const Entry = require("../../../models/entry");
  const Entries = require("../../../models/entries");
  const fixEntryGhosts = require("../entry-ghosts");
  // Resolves to { err, report } instead of rejecting, so a spec can
  // assert on either
  const settle_fixEntryGhosts = (...args) =>
    fixEntryGhosts(...args).then(
      (report) => ({ err: null, report }),
      (err) => ({ err, report: undefined })
    );

  function missingError() {
    return new storage.NotFoundError();
  }

  // No file matches ignoring case either, unless a spec says otherwise
  beforeEach(function () {
    spyOn(storage, "resolveCaseInsensitive").and.callFake(async function () {
      throw missingError();
    });
  });

  function fileStat() {
    return { isDirectory: false, size: 1, modified: 1 };
  }

  function folderPostHTML(folder) {
    return (
      '<section class="multi-file-post" data-folder="' +
      folder +
      '">' +
      "</section>"
    );
  }

  it("does nothing when every entry resolves to its own path on disk", async function () {
    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      await iterator({ id: "/foo.txt", path: "/foo.txt" });
    });
    spyOn(storage, "stat").and.callFake(async function () {
      return fileStat();
    });
    spyOn(Entry, "set");
    spyOn(Entry, "drop");

    const { err, report } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(report).toBeUndefined();
    expect(Entry.set).not.toHaveBeenCalled();
    expect(Entry.drop).not.toHaveBeenCalled();
  });

  it("skips deleted entries entirely", async function () {
    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      await iterator({ id: "/foo.txt", path: "/foo.txt", deleted: true });
    });
    spyOn(storage, "stat");
    spyOn(Entry, "set");
    spyOn(Entry, "drop");

    const { err, report } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(report).toBeUndefined();
    expect(storage.stat).not.toHaveBeenCalled();
    expect(Entry.set).not.toHaveBeenCalled();
    expect(Entry.drop).not.toHaveBeenCalled();
  });

  it("corrects an entry's path when the file exists under a different case", async function () {
    const entry = { id: "/Foo.txt", path: "/Foo.txt" };

    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      await iterator(entry);
    });

    spyOn(storage, "stat").and.callFake(async function (blogID, path) {
      // only the lowercased candidate exists on disk
      if (path.toLowerCase() === path) return fileStat();
      throw missingError();
    });

    spyOn(Entry, "set").and.callFake(async function (blogID, path, updates) {
      expect(blogID).toBe("blog-id");
      expect(path).toBe("/Foo.txt");
      expect(updates).toEqual({ path: "/foo.txt" });
    });
    spyOn(Entry, "drop");

    const { err, report } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(Entry.set).toHaveBeenCalled();
    expect(Entry.drop).not.toHaveBeenCalled();
    expect(report).toEqual([
      ["CASE", { oldPath: "/Foo.txt", path: "/foo.txt" }],
    ]);
  });

  it("drops an entry when no file exists on disk for it", async function () {
    const entry = { id: "/missing.txt", path: "/missing.txt" };

    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      await iterator(entry);
    });

    spyOn(storage, "stat").and.callFake(async function () {
      throw missingError();
    });

    spyOn(Entry, "set");
    spyOn(Entry, "drop").and.callFake(async function (blogID, id) {
      expect(blogID).toBe("blog-id");
      expect(id).toBe("/missing.txt");
    });

    const { err, report } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(Entry.set).not.toHaveBeenCalled();
    expect(Entry.drop).toHaveBeenCalled();
    expect(report).toEqual([
      ["MISSING", { id: "/missing.txt", path: "/missing.txt" }],
    ]);
  });

  it("keeps an entry whose file is on disk under a folder of a different case", async function () {
    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      await iterator({ id: "/posts/a.txt", path: "/posts/a.txt" });
    });
    // Only "/Posts/a.txt" is on disk, so every lowercased candidate misses
    spyOn(storage, "stat").and.callFake(async function () {
      throw missingError();
    });
    storage.resolveCaseInsensitive.and.callFake(async function (blogID, path) {
      expect(path).toBe("/posts/a.txt");
      return "/Posts/a.txt";
    });
    spyOn(Entry, "set");
    spyOn(Entry, "drop");

    const { err, report } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(Entry.set).not.toHaveBeenCalled();
    expect(Entry.drop).not.toHaveBeenCalled();
    expect(report).toEqual([
      [
        "CASE_MISMATCH",
        { id: "/posts/a.txt", path: "/posts/a.txt", onDisk: "/Posts/a.txt" },
      ],
    ]);
  });

  it("drops no entries when too many of a blog's files are missing at once", async function () {
    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      for (let i = 0; i < 20; i++)
        await iterator({ id: "/" + i + ".txt", path: "/" + i + ".txt" });
    });
    // 11 of the 20 files are gone: more than 10, and more than 10%
    spyOn(storage, "stat").and.callFake(async function (blogID, path) {
      if (parseInt(path.slice(1)) < 11) throw missingError();
      return fileStat();
    });
    spyOn(Entry, "drop");

    const { err, report } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(Entry.drop).not.toHaveBeenCalled();
    expect(report).toEqual([
      [
        "TOO_MANY_MISSING",
        {
          missing: 11,
          entries: 20,
          sample: ["/0.txt", "/1.txt", "/2.txt", "/3.txt", "/4.txt"],
        },
      ],
    ]);
  });

  it("still drops many missing entries when they are a small share of the blog", async function () {
    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      for (let i = 0; i < 200; i++)
        await iterator({ id: "/" + i + ".txt", path: "/" + i + ".txt" });
    });
    spyOn(storage, "stat").and.callFake(async function (blogID, path) {
      if (parseInt(path.slice(1)) < 11) throw missingError();
      return fileStat();
    });
    spyOn(Entry, "drop").and.callFake(async function () {});

    const { err, report } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(Entry.drop).toHaveBeenCalledTimes(11);
    expect(report.length).toBe(11);
  });

  it("drops by id rather than the stale path when an entry's id has since changed", async function () {
    const entry = { id: "/renamed.txt", path: "/old-path.txt" };

    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      await iterator(entry);
    });

    spyOn(storage, "stat").and.callFake(async function () {
      throw missingError();
    });

    spyOn(Entry, "drop").and.callFake(async function (blogID, id) {
      expect(id).toBe("/renamed.txt");
    });

    const { err } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(Entry.drop).toHaveBeenCalled();
  });

  it("treats a folder post as a ghost only when its '+' source folder is gone", async function () {
    const entry = {
      id: "/album",
      path: "/album",
      html: folderPostHTML("/Album +"),
    };

    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      await iterator(entry);
    });

    spyOn(storage, "stat").and.callFake(async function (blogID, path) {
      expect(path).toBe("/Album +");
      return { isDirectory: true, size: 0, modified: 1 };
    });

    spyOn(Entry, "drop");

    const { err, report } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(report).toBeUndefined();
    expect(storage.stat.calls.count()).toBe(1);
    expect(Entry.drop).not.toHaveBeenCalled();
  });

  describe("with paths waiting in the build queue", function () {
    const buildQueue = require("../../buildQueue");
    const blogID = "blog-entry-ghosts-queue";

    afterEach(async function () {
      await buildQueue.clear(blogID);
      await buildQueue.alarm.cancel(blogID);
    });

    it("leaves an entry whose file's deletion is still to be built", async function () {
      spyOn(Entries, "each").and.callFake(async function (id, iterator) {
        await iterator({ id: "/Queued.txt", path: "/Queued.txt" });
        await iterator({ id: "/gone.txt", path: "/gone.txt" });
      });
      spyOn(storage, "stat").and.callFake(async function () {
        throw missingError();
      });
      spyOn(Entry, "drop").and.callFake(async function () {});

      // Dropbox names a deleted file in lower case
      await buildQueue.add(blogID, ["/queued.txt"]);

      const { err, report } = await settle_fixEntryGhosts({ id: blogID });
      expect(err).toBeNull();
      expect(report).toEqual([
        ["MISSING", { id: "/gone.txt", path: "/gone.txt" }],
      ]);
      expect(Entry.drop).toHaveBeenCalledTimes(1);
      expect(Entry.drop).toHaveBeenCalledWith(blogID, "/gone.txt");
    });

    it("leaves a folder post whose source folder is still to be built", async function () {
      spyOn(Entries, "each").and.callFake(async function (id, iterator) {
        await iterator({
          id: "/album",
          path: "/album",
          html: folderPostHTML("/Album +"),
        });
      });
      spyOn(storage, "stat").and.callFake(async function () {
        throw missingError();
      });
      spyOn(Entry, "drop");

      await buildQueue.queueUnlocked(blogID, ["/Album +"]);

      const { err, report } = await settle_fixEntryGhosts({ id: blogID });
      expect(err).toBeNull();
      expect(report).toBeUndefined();
      expect(Entry.drop).not.toHaveBeenCalled();
    });
  });

  it("drops a folder post whose source folder no longer exists", async function () {
    const entry = {
      id: "/album",
      path: "/album",
      html: folderPostHTML("/Album +"),
    };

    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      await iterator(entry);
    });

    spyOn(storage, "stat").and.callFake(async function () {
      throw missingError();
    });

    spyOn(Entry, "drop").and.callFake(async function (blogID, id) {
      expect(id).toBe("/album");
    });

    const { err, report } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(Entry.drop).toHaveBeenCalled();
    expect(report).toEqual([["MISSING", { id: "/album", path: "/album" }]]);
  });

  it("does not drop an entry when checking its file fails for another reason", async function () {
    const readError = Object.assign(new Error("EIO"), { code: "EIO" });

    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      await iterator({ id: "/foo.txt", path: "/foo.txt" });
    });
    spyOn(storage, "stat").and.callFake(async function () {
      throw readError;
    });
    spyOn(Entry, "set");
    spyOn(Entry, "drop");

    const { err, report } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBe(readError);
    expect(report).toBeUndefined();
    expect(Entry.set).not.toHaveBeenCalled();
    expect(Entry.drop).not.toHaveBeenCalled();
  });

  it("does not drop a folder post when checking its source folder fails for another reason", async function () {
    const readError = Object.assign(new Error("EIO"), { code: "EIO" });

    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      await iterator({
        id: "/album",
        path: "/album",
        html: folderPostHTML("/Album +"),
      });
    });
    spyOn(storage, "stat").and.callFake(async function () {
      throw readError;
    });
    spyOn(Entry, "drop");

    const { err } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBe(readError);
    expect(Entry.drop).not.toHaveBeenCalled();
  });

  it("keeps an entry whose file has become a symlink", async function () {
    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      await iterator({ id: "/foo.txt", path: "/foo.txt" });
    });
    spyOn(storage, "stat").and.callFake(async function () {
      throw Object.assign(new Error("Symbolic links are not supported"), {
        code: "ELOOP",
      });
    });
    spyOn(Entry, "set");
    spyOn(Entry, "drop");

    const { err, report } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(report).toBeUndefined();
    expect(Entry.set).not.toHaveBeenCalled();
    expect(Entry.drop).not.toHaveBeenCalled();
  });

  it("propagates an error raised while iterating entries", async function () {
    const iterationError = new Error("redis exploded");

    spyOn(Entries, "each").and.callFake(async function () {
      throw iterationError;
    });
    spyOn(Entry, "set");
    spyOn(Entry, "drop");

    const { err, report } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBe(iterationError);
    expect(report).toBeUndefined();
    expect(Entry.set).not.toHaveBeenCalled();
    expect(Entry.drop).not.toHaveBeenCalled();
  });

  it("propagates an error from Entry.drop without dropping remaining ghosts", async function () {
    const dropError = new Error("drop exploded");
    const entries = [
      { id: "/a.txt", path: "/a.txt" },
      { id: "/b.txt", path: "/b.txt" },
    ];

    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      for (const entry of entries) await iterator(entry);
    });

    spyOn(storage, "stat").and.callFake(async function () {
      throw missingError();
    });

    let dropCalls = 0;
    spyOn(Entry, "drop").and.callFake(async function (blogID, id) {
      dropCalls++;
      throw dropError;
    });

    const { err } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBe(dropError);
    expect(dropCalls).toBe(1);
  });
});
