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

  it("corrects an entry's path when the file on disk has capitals the entry lacks", async function () {
    // 15 Nov 2026: entries stored under /posts/ with the folder on disk at
    // /Posts/ were all dropped, because only lowercased candidates were tried
    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      await iterator({ id: "/posts/a.md", path: "/posts/a.md" });
    });
    spyOn(storage, "stat").and.callFake(async function (blogID, path) {
      if (path === "/Posts/a.md") return fileStat();
      throw missingError();
    });
    spyOn(Entry, "get").and.callFake(async function () {});
    spyOn(storage, "resolveCaseInsensitive").and.callFake(
      async function (blogID, path) {
        if (path === "/posts/a.md") return "/Posts/a.md";
        throw missingError();
      }
    );
    spyOn(Entry, "set").and.callFake(async function () {});
    spyOn(Entry, "drop");

    const { err, report } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(Entry.drop).not.toHaveBeenCalled();
    expect(Entry.set).toHaveBeenCalledWith("blog-id", "/posts/a.md", {
      path: "/Posts/a.md",
    });
    expect(report).toEqual([
      ["CASE", { oldPath: "/posts/a.md", path: "/Posts/a.md" }],
    ]);
  });

  it("drops a stale entry rather than duplicate the live one stored at its file's path", async function () {
    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      await iterator({ id: "/posts/a.md", path: "/posts/a.md" });
      await iterator({ id: "/Posts/a.md", path: "/Posts/a.md" });
    });
    spyOn(storage, "stat").and.callFake(async function (blogID, path) {
      if (path === "/Posts/a.md") return fileStat();
      throw missingError();
    });
    spyOn(storage, "resolveCaseInsensitive").and.callFake(async function () {
      return "/Posts/a.md";
    });
    spyOn(Entry, "get").and.callFake(async function (blogID, path) {
      if (path === "/Posts/a.md") return { id: path, path };
    });
    spyOn(Entry, "set");
    spyOn(Entry, "drop").and.callFake(async function () {});

    const { err, report } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(Entry.set).not.toHaveBeenCalled();
    expect(Entry.drop).toHaveBeenCalledTimes(1);
    expect(Entry.drop).toHaveBeenCalledWith("blog-id", "/posts/a.md");
    expect(report).toEqual([
      ["MISSING", { id: "/posts/a.md", path: "/posts/a.md" }],
    ]);
  });

  it("does not drop an entry whose id is the spelling its file is back under", async function () {
    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      await iterator({ id: "/Foo.txt", path: "/foo.txt" });
    });
    spyOn(storage, "stat").and.callFake(async function (blogID, path) {
      if (path === "/Foo.txt") return fileStat();
      throw missingError();
    });
    spyOn(storage, "resolveCaseInsensitive").and.callFake(async function () {
      return "/Foo.txt";
    });
    spyOn(Entry, "get").and.callFake(async function (blogID, path) {
      if (path === "/Foo.txt") return { id: "/Foo.txt", path: "/foo.txt" };
    });
    spyOn(Entry, "set").and.callFake(async function () {});
    spyOn(Entry, "drop");

    const { err } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(Entry.drop).not.toHaveBeenCalled();
    expect(Entry.set).toHaveBeenCalledTimes(1);
    expect(Entry.set).toHaveBeenCalledWith("blog-id", "/Foo.txt", {
      path: "/Foo.txt",
    });
  });

  it("rewrites only the first of two stale entries for the same file", async function () {
    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      await iterator({ id: "/posts/a.md", path: "/posts/a.md" });
      await iterator({ id: "/POSTS/a.md", path: "/POSTS/a.md" });
    });
    spyOn(storage, "stat").and.callFake(async function (blogID, path) {
      if (path === "/Posts/a.md") return fileStat();
      throw missingError();
    });
    spyOn(storage, "resolveCaseInsensitive").and.callFake(async function () {
      return "/Posts/a.md";
    });
    spyOn(Entry, "get").and.callFake(async function () {});
    spyOn(Entry, "set").and.callFake(async function () {});
    spyOn(Entry, "drop").and.callFake(async function () {});

    const { err } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(Entry.set).toHaveBeenCalledTimes(1);
    expect(Entry.set).toHaveBeenCalledWith("blog-id", "/posts/a.md", {
      path: "/Posts/a.md",
    });
    expect(Entry.drop).toHaveBeenCalledTimes(1);
    expect(Entry.drop).toHaveBeenCalledWith("blog-id", "/POSTS/a.md");
  });

  it("does not move an entry onto a directory with the same name", async function () {
    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      await iterator({ id: "/Notes.md", path: "/Notes.md" });
    });
    spyOn(storage, "stat").and.callFake(async function (blogID, path) {
      if (path === "/notes.md") return { isDirectory: true, size: 0 };
      throw missingError();
    });
    spyOn(storage, "resolveCaseInsensitive").and.callFake(async function () {
      return "/notes.md";
    });
    spyOn(Entry, "set");
    spyOn(Entry, "drop").and.callFake(async function () {});

    const { err } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(Entry.set).not.toHaveBeenCalled();
    expect(Entry.drop).toHaveBeenCalledTimes(1);
    expect(Entry.drop).toHaveBeenCalledWith("blog-id", "/Notes.md");
  });

  it("refuses to drop a large share of a blog's entries in one run", async function () {
    const entries = [];
    for (let i = 0; i < 20; i++)
      entries.push({ id: `/post-${i}.md`, path: `/post-${i}.md` });

    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      for (const entry of entries) await iterator(entry);
    });
    // 12 of the 20 files are missing
    spyOn(storage, "stat").and.callFake(async function (blogID, path) {
      if (Number(path.match(/\d+/)[0]) < 12) throw missingError();
      return fileStat();
    });
    spyOn(storage, "resolveCaseInsensitive").and.callFake(async function () {
      throw missingError();
    });
    spyOn(Entry, "set");
    spyOn(Entry, "drop");

    const { err, report } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err.code).toBe("EMASSDROP");
    expect(err.continueFix).toBe(true);
    expect(err.message).toContain("12 of 20");
    expect(err.report).toEqual([]);
    expect(report).toBeUndefined();
    expect(Entry.drop).not.toHaveBeenCalled();
    expect(Entry.set).not.toHaveBeenCalled();
  });

  it("still fixes paths when it refuses to drop", async function () {
    const entries = [{ id: "/Foo.txt", path: "/Foo.txt" }];
    for (let i = 0; i < 12; i++)
      entries.push({ id: `/gone-${i}.md`, path: `/gone-${i}.md` });

    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      for (const entry of entries) await iterator(entry);
    });
    spyOn(storage, "stat").and.callFake(async function (blogID, path) {
      if (path === "/foo.txt") return fileStat();
      throw missingError();
    });
    spyOn(storage, "resolveCaseInsensitive").and.callFake(async function () {
      throw missingError();
    });
    spyOn(Entry, "get").and.callFake(async function () {});
    spyOn(Entry, "set").and.callFake(async function () {});
    spyOn(Entry, "drop");

    const { err } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err.code).toBe("EMASSDROP");
    expect(err.report).toEqual([
      ["CASE", { oldPath: "/Foo.txt", path: "/foo.txt" }],
    ]);
    expect(Entry.set).toHaveBeenCalledTimes(1);
    expect(Entry.set).toHaveBeenCalledWith("blog-id", "/Foo.txt", {
      path: "/foo.txt",
    });
    expect(Entry.drop).not.toHaveBeenCalled();
  });

  it("drops a large share when told to", async function () {
    const entries = [];
    for (let i = 0; i < 12; i++)
      entries.push({ id: `/gone-${i}.md`, path: `/gone-${i}.md` });

    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      for (const entry of entries) await iterator(entry);
    });
    spyOn(storage, "stat").and.callFake(async function () {
      throw missingError();
    });
    spyOn(storage, "resolveCaseInsensitive").and.callFake(async function () {
      throw missingError();
    });
    spyOn(Entry, "drop").and.callFake(async function () {});

    const report = await fixEntryGhosts(
      { id: "blog-id" },
      { allowMassDrop: true }
    );
    expect(Entry.drop).toHaveBeenCalledTimes(12);
    expect(report.length).toBe(12);
  });

  it("still drops ghosts that are a small share of the blog", async function () {
    const entries = [];
    for (let i = 0; i < 50; i++)
      entries.push({ id: `/post-${i}.md`, path: `/post-${i}.md` });

    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      for (const entry of entries) await iterator(entry);
    });
    // 10 of the 50 files are missing: past the minimum, under the share
    spyOn(storage, "stat").and.callFake(async function (blogID, path) {
      if (Number(path.match(/\d+/)[0]) < 10) throw missingError();
      return fileStat();
    });
    spyOn(storage, "resolveCaseInsensitive").and.callFake(async function () {
      throw missingError();
    });
    spyOn(Entry, "drop").and.callFake(async function () {});

    const { err, report } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBeNull();
    expect(Entry.drop).toHaveBeenCalledTimes(10);
    expect(report.length).toBe(10);
  });

  it("does not drop an entry when the case-insensitive lookup fails for another reason", async function () {
    const readError = Object.assign(new Error("redis down"), {
      code: "ECONNREFUSED",
    });

    spyOn(Entries, "each").and.callFake(async function (blogID, iterator) {
      await iterator({ id: "/foo.txt", path: "/foo.txt" });
    });
    spyOn(storage, "stat").and.callFake(async function () {
      throw missingError();
    });
    spyOn(storage, "resolveCaseInsensitive").and.callFake(async function () {
      throw readError;
    });
    spyOn(Entry, "drop");

    const { err } = await settle_fixEntryGhosts({ id: "blog-id" });
    expect(err).toBe(readError);
    expect(Entry.drop).not.toHaveBeenCalled();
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
