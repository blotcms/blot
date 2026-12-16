describe("adding an import to the site's folder", function () {
  global.test.blog();

  const fs = require("fs-extra");
  const { join } = require("path");
  const client = require("../../../../models/client");
  const folder = require("../../../../storage/folder");
  const sync = require("../../../../sync");
  const place = require("../place");
  const tempDir = require("../../../../helper/tempDir")();

  let importDirectory;

  // An import directory as a finished import leaves it: output/ holding
  // files (path -> contents), a result.zip and the destination
  async function finishedImport(files, path = "/Imported") {
    importDirectory = join(
      tempDir,
      "import",
      this.blog.id,
      "Test-" + Date.now() + "." + Math.random().toString(16).slice(2)
    );
    for (const rel of Object.keys(files))
      await fs.outputFile(join(importDirectory, "output", rel), files[rel]);
    await fs.outputFile(join(importDirectory, "result.zip"), "zip");
    await fs.outputJson(join(importDirectory, "destination.json"), {
      type: "folder",
      path,
    });
  }

  function run(blog, mode) {
    return place.place({ blog, importDirectory, importID: "test", mode });
  }

  const read = (blog, path) =>
    folder.read(blog.id, path).then((buffer) => buffer.toString());

  const exists = (blog, path) => folder.exists(blog.id, path);

  beforeEach(function () {
    spyOn(client, "publish").and.returnValue(Promise.resolve());
  });

  afterEach(async function () {
    if (importDirectory) await fs.remove(importDirectory);
  });

  it("adds every file to a new folder and keeps the ZIP", async function () {
    await finishedImport.call(this, {
      "2024/01-02-hello/post.txt": "Link: /hello\n\n# Hello",
      "2024/01-02-hello/_image.jpg": "jpg",
      "Pages/about.txt": "Page: yes\n\n# About",
    });

    const state = await run(this.blog);

    expect(state.state).toBe("done");
    expect(state.added).toBe(3);
    expect(await read(this.blog, "/Imported/2024/01-02-hello/post.txt")).toBe(
      "Link: /hello\n\n# Hello"
    );
    expect(await exists(this.blog, "/Imported/Pages/about.txt")).toBe(true);
    expect(await fs.pathExists(join(importDirectory, "result.zip"))).toBe(true);
    expect((await place.readState(importDirectory)).state).toBe("done");
  });

  it("names the import in the message of a client that takes one change", async function () {
    const blogFolder = require("../../../../clients/folder");
    spyOn(blogFolder, "writesAtOnce").and.returnValue(true);
    spyOn(blogFolder, "writeMany").and.callFake(async (blog, files) => {
      for (const file of files)
        await folder.writeFrom(blog.id, file.path, file.sourcePath);
    });
    await finishedImport.call(this, { "2024/01-02-hello.txt": "Hello" });
    await fs.outputFile(
      join(importDirectory, "identifier.txt"),
      "export\n.zip"
    );

    const state = await place.place({
      blog: this.blog,
      importDirectory,
      importID: "Ghost-1.abc",
    });

    expect(state.state).toBe("done");
    expect(blogFolder.writeMany).toHaveBeenCalledWith(
      jasmine.anything(),
      jasmine.any(Array),
      { message: "Import from Ghost (export .zip)" }
    );
  });

  it("stops before writing anything when a file is in the way", async function () {
    await global.test.folder.writeFiles(this.blog.id, {
      "/Imported/2024/01-02-hello.txt": "Mine",
    });
    await finishedImport.call(this, {
      "2024/01-02-hello.txt": "Theirs",
      "2024/03-04-other.txt": "Other",
    });

    const state = await run(this.blog);

    expect(state.state).toBe("waiting");
    expect(state.conflicts).toEqual({ files: 1, addresses: 0 });
    expect(await read(this.blog, "/Imported/2024/01-02-hello.txt")).toBe(
      "Mine"
    );
    expect(await exists(this.blog, "/Imported/2024/03-04-other.txt")).toBe(
      false
    );
    const conflicts = await place.readConflicts(importDirectory);
    expect(conflicts.files[0].path).toBe("/Imported/2024/01-02-hello.txt");
  });

  it("finds a file in the way whatever its case", async function () {
    await global.test.folder.writeFiles(this.blog.id, {
      "/imported/2024/01-02-HELLO.txt": "Mine",
    });
    await finishedImport.call(this, { "2024/01-02-hello.txt": "Theirs" });

    expect((await run(this.blog)).state).toBe("waiting");
  });

  it("finds a file where the import needs a folder", async function () {
    await global.test.folder.writeFiles(this.blog.id, {
      "/Imported/2024": "a file called 2024",
    });
    await finishedImport.call(this, { "2024/01-02-hello.txt": "Theirs" });

    const state = await run(this.blog);

    expect(state.state).toBe("waiting");
    expect((await place.readConflicts(importDirectory)).files[0].path).toBe(
      "/Imported/2024"
    );
  });

  it("joins folders already there as they are spelled", async function () {
    await global.test.folder.writeFiles(this.blog.id, {
      "/Imported/Notes/mine.txt": "Mine",
    });
    await finishedImport.call(
      this,
      { "notes/theirs.txt": "Theirs" },
      "/imported"
    );

    expect((await run(this.blog)).state).toBe("done");
    expect(await read(this.blog, "/Imported/Notes/theirs.txt")).toBe("Theirs");
    expect(await read(this.blog, "/Imported/Notes/mine.txt")).toBe("Mine");
  });

  it("counts a file already there with the same bytes as added", async function () {
    await global.test.folder.writeFiles(this.blog.id, {
      "/Imported/2024/01-02-hello.txt": "Same",
    });
    await finishedImport.call(this, {
      "2024/01-02-hello.txt": "Same",
      "2024/03-04-other.txt": "Other",
    });

    const state = await run(this.blog);

    expect(state.state).toBe("done");
    expect(state.added).toBe(2);
    expect(await read(this.blog, "/Imported/2024/03-04-other.txt")).toBe(
      "Other"
    );
  });

  it("skips a post in the way with its images and adds the rest", async function () {
    await global.test.folder.writeFiles(this.blog.id, {
      "/Imported/2024/01-02-hello/post.txt": "Mine",
    });
    await finishedImport.call(this, {
      "2024/01-02-hello/post.txt": "Theirs",
      "2024/01-02-hello/image.jpg": "jpg",
      "2024/03-04-other.txt": "Other",
    });

    expect((await run(this.blog)).state).toBe("waiting");

    const state = await run(this.blog, "skip");

    expect(state.state).toBe("done");
    expect(state.skipped).toBe(1);
    expect(await read(this.blog, "/Imported/2024/01-02-hello/post.txt")).toBe(
      "Mine"
    );
    expect((await place.readState(importDirectory)).mode).toBe("skip");
    const skipped = await place.readSkipped(importDirectory);
    expect(skipped.files.map((file) => file.path)).toEqual([
      "/Imported/2024/01-02-hello/post.txt",
    ]);
    expect(skipped.addresses).toEqual([]);
    expect(
      await exists(this.blog, "/Imported/2024/01-02-hello/image.jpg")
    ).toBe(false);
    expect(await read(this.blog, "/Imported/2024/03-04-other.txt")).toBe(
      "Other"
    );
  });

  it("stops when a post has an address the site already uses", async function () {
    const blog = this.blog;
    await sync(blog.id, async function (syncFolder) {
      await global.test.folder.writeFiles(blog.id, {
        "/mine.txt": "Link: /hello\n\n# Mine",
      });
      await syncFolder.update("/mine.txt");
    });
    await finishedImport.call(this, {
      "2024/01-02-hello.txt": "Link: /Hello/\n\n# Theirs",
    });

    const state = await run(blog);

    expect(state.state).toBe("waiting");
    expect(state.conflicts).toEqual({ files: 0, addresses: 1 });
    const conflicts = await place.readConflicts(importDirectory);
    expect(conflicts.addresses[0]).toEqual(
      jasmine.objectContaining({ address: "/hello", path: "/mine.txt" })
    );
    expect(await exists(blog, "/Imported/2024/01-02-hello.txt")).toBe(false);
  });

  it("lists a post in the way once, not again for its address", async function () {
    const blog = this.blog;
    await sync(blog.id, async function (syncFolder) {
      await global.test.folder.writeFiles(blog.id, {
        "/Imported/2024/01-02-hello.txt": "Link: /hello\n\n# Edited",
      });
      await syncFolder.update("/Imported/2024/01-02-hello.txt");
    });
    await finishedImport.call(this, {
      "2024/01-02-hello.txt": "Link: /hello\n\n# Theirs",
    });

    const state = await run(blog);

    expect(state.state).toBe("waiting");
    expect(state.conflicts).toEqual({ files: 1, addresses: 0 });
    const conflicts = await place.readConflicts(importDirectory);
    expect(conflicts.files.map((file) => file.path)).toEqual([
      "/Imported/2024/01-02-hello.txt",
    ]);
    expect(conflicts.addresses).toEqual([]);
  });

  it("ignores an address an old post gave up, which is now a redirect", async function () {
    const blog = this.blog;
    await sync(blog.id, async function (syncFolder) {
      await global.test.folder.writeFiles(blog.id, {
        "/mine.txt": "Link: /hello\n\n# Mine",
      });
      await syncFolder.update("/mine.txt");
    });
    await sync(blog.id, async function (syncFolder) {
      await global.test.folder.writeFiles(blog.id, {
        "/mine.txt": "Link: /moved\n\n# Mine",
      });
      await syncFolder.update("/mine.txt");
    });
    await finishedImport.call(this, {
      "2024/01-02-hello.txt": "Link: /hello\n\n# Theirs",
    });

    expect((await run(blog)).state).toBe("done");
  });

  it("never counts its own posts as taking an address", async function () {
    const blog = this.blog;
    // An earlier run placed and built the first of two posts which share
    // an address
    await sync(blog.id, async function (syncFolder) {
      await global.test.folder.writeFiles(blog.id, {
        "/Imported/2024/01-02-a.txt": "Link: /same\n\n# A",
      });
      await syncFolder.update("/Imported/2024/01-02-a.txt");
    });
    await finishedImport.call(this, {
      "2024/01-02-a.txt": "Link: /same\n\n# A",
      "2024/01-03-b.txt": "Link: /same\n\n# B",
    });

    expect((await run(blog)).state).toBe("done");
  });

  it("leaves out files no client takes", async function () {
    await finishedImport.call(this, {
      "2024/01-02-hello.txt": "Hello",
      "2024/notes.tmp": "tmp",
    });

    const state = await run(this.blog);

    expect(state.state).toBe("done");
    expect(state.ignored).toBe(1);
    expect(await exists(this.blog, "/Imported/2024/notes.tmp")).toBe(false);
  });

  it("refuses an import that was cancelled, writing nothing", async function () {
    await finishedImport.call(this, { "2024/01-02-hello.txt": "Hello" });
    await fs.outputFile(join(importDirectory, "cancelled.txt"), "true");

    await expectAsync(run(this.blog)).toBeRejectedWith(
      jasmine.objectContaining({ code: "ENOTREADY" })
    );
    expect(await exists(this.blog, "/Imported/2024/01-02-hello.txt")).toBe(
      false
    );
  });

  it("stops when cancelled, keeping the import and its ZIP", async function () {
    await finishedImport.call(this, {
      "2024/01-02-hello.txt": "Hello",
      "2024/03-04-other.txt": "Other",
    });
    const writeFrom = require("../../../../clients/folder").writeFrom;
    spyOn(require("../../../../clients/folder"), "writeFrom").and.callFake(
      async function (...args) {
        await place.cancel(importDirectory);
        return writeFrom(...args);
      }
    );

    const state = await run(this.blog);

    expect(state.state).toBe("cancelled");
    expect(await fs.pathExists(join(importDirectory, "result.zip"))).toBe(true);
    expect(await fs.pathExists(join(importDirectory, "cancelled.txt"))).toBe(
      false
    );

    // A cancel sent before a run starts is honoured
    require("../../../../clients/folder").writeFrom.and.callThrough();
    expect((await run(this.blog)).state).toBe("cancelled");

    // and once cleared it runs again, queueing what the first run wrote
    // as well, in case it was stopped before queueing it
    const buildQueue = require("../../../../sync/buildQueue");
    spyOn(buildQueue, "add").and.callThrough();
    await place.clearCancel(importDirectory);
    expect((await run(this.blog)).state).toBe("done");
    const queued = buildQueue.add.calls.allArgs().map((args) => args[1][0]);
    expect(queued).toContain("/Imported/2024/01-02-hello.txt");
    expect(queued).toContain("/Imported/2024/03-04-other.txt");
  });

  it("stops when two of its own files differ only in case", async function () {
    await finishedImport.call(this, {
      "Undated/Hello.txt": "One",
      "Undated/hello.txt": "Two",
    });

    const state = await run(this.blog);

    expect(state.state).toBe("waiting");
    expect(state.conflicts).toEqual({ files: 1, addresses: 0 });
    expect(await exists(this.blog, "/Imported/Undated/Hello.txt")).toBe(false);
  });

  it("keeps the address of a post it skipped for being in the way", async function () {
    const blog = this.blog;
    await sync(blog.id, async function (syncFolder) {
      await global.test.folder.writeFiles(blog.id, {
        "/Imported/a.txt": "Link: /same\n\n# Mine",
      });
      await syncFolder.update("/Imported/a.txt");
    });
    await finishedImport.call(this, {
      "a.txt": "Link: /other\n\n# Theirs",
      "b.txt": "Link: /same\n\n# B",
      "c.txt": "C",
    });

    const state = await run(blog, "skip");

    expect(state.state).toBe("done");
    expect(state.skipped).toBe(2);
    expect(await exists(blog, "/Imported/b.txt")).toBe(false);
    expect(await read(blog, "/Imported/c.txt")).toBe("C");
  });

  it("writes again, on a retry, files whose bytes are already there", async function () {
    await global.test.folder.writeFiles(this.blog.id, {
      "/Imported/a.txt": "A",
    });
    await finishedImport.call(this, { "a.txt": "A" });
    // An earlier run, which may not have reached the client's storage
    await fs.outputJson(join(importDirectory, "placement.json"), {
      path: "/Imported",
      state: "failed",
      added: 1,
    });
    const clientFolder = require("../../../../clients/folder");
    spyOn(clientFolder, "writeFrom").and.callThrough();

    expect((await run(this.blog)).state).toBe("done");
    expect(clientFolder.writeFrom.calls.allArgs().map((a) => a[1])).toContain(
      "/Imported/a.txt"
    );
  });

  it("tells a post called post.txt from a post's directory", async function () {
    await finishedImport.call(this, {
      "Pages/post.txt": "Page: yes\n\n# Post",
      "Pages/about.txt": "Page: yes\n\n# About",
      "2024/01-02-hello/post.txt": "# Hello",
      "2024/01-02-hello/_a.jpg": "jpg",
    });

    const { groups } = await place.manifest(join(importDirectory, "output"));
    const ids = groups.map((group) => group.id).sort();

    expect(ids).toEqual([
      "2024/01-02-hello",
      "Pages/about.txt",
      "Pages/post.txt",
    ]);
  });

  it("won't mark an import declined while its files are being added", async function () {
    await finishedImport.call(this, { "2024/01-02-hello.txt": "Hello" });
    await fs.outputJson(join(importDirectory, "running.txt"), {
      expiresAt: Date.now() + 60 * 1000,
    });

    await expectAsync(place.decline(importDirectory)).toBeRejectedWith(
      jasmine.objectContaining({ code: "EBUSY" })
    );
    expect(await place.readState(importDirectory)).toBe(null);
  });

  it("refuses a destination whose files would not be published", async function () {
    await finishedImport.call(
      this,
      { "2024/01-02-hello.txt": "Hello" },
      "/_old"
    );

    await expectAsync(run(this.blog)).toBeRejectedWith(
      jasmine.objectContaining({ code: "ENOTREADY" })
    );
  });
});
