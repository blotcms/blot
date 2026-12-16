// Paths a sync mirrored into the folder wait in the build queue until a slice
// builds them, under the folder lock, so a deploy that kills a slice leaves
// the rest for the alarm.
describe("build queue", function () {
  const buildQueue = require("../buildQueue");
  const folderLock = require("../lock");
  const client = require("../../models/client");
  const Entry = require("../../models/entry");

  global.test.timeout(60 * 1000);
  global.test.blog();

  afterEach(async function () {
    await buildQueue.clear(this.blog.id);
    await buildQueue.alarm.cancel(this.blog.id);
    await folderLock.clearWanted(this.blog.id);
  });

  // A folder for buildSlice which records the paths it builds and holds the
  // build of each until onUpdate resolves
  function fakeFolder(onUpdate) {
    const built = [];
    return {
      built,
      signal: new AbortController().signal,
      log: function () {},
      update: async function (path) {
        built.push(path);
        if (onUpdate) await onUpdate(path);
      },
    };
  }

  it("lists paths in the order they were queued, templates first", async function () {
    const blogID = this.blog.id;

    await buildQueue.add(blogID, ["/a.txt", "b.txt"]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await buildQueue.add(blogID, ["/c.txt", "/Templates/blog/entry.html"]);
    // Queued again: keeps its place
    await buildQueue.add(blogID, ["/a.txt"]);

    expect(await buildQueue.next(blogID, 10)).toEqual([
      "/Templates/blog/entry.html",
      "/a.txt",
      "/b.txt",
      "/c.txt",
    ]);
    expect(await buildQueue.next(blogID, 2)).toEqual([
      "/Templates/blog/entry.html",
      "/a.txt",
    ]);
    expect(await buildQueue.size(blogID)).toBe(4);
  });

  it("puts the paths asked for first ahead of the rest", async function () {
    const blogID = this.blog.id;

    await buildQueue.add(blogID, ["/a.txt", "/b.txt", "/c.txt"]);

    expect(
      await buildQueue.next(blogID, 2, { first: ["/c.txt", "/gone.txt"] })
    ).toEqual(["/c.txt", "/a.txt"]);
  });

  it("records when the queue began, and removes paths", async function () {
    const blogID = this.blog.id;
    const before = Date.now();

    expect(await buildQueue.since(blogID)).toBe(null);

    await buildQueue.add(blogID, ["/a.txt"]);
    const since = await buildQueue.since(blogID);
    expect(since).toBeGreaterThanOrEqual(before);

    // Later paths don't move it
    await new Promise((resolve) => setTimeout(resolve, 5));
    await buildQueue.add(blogID, ["/b.txt"]);
    expect(await buildQueue.since(blogID)).toBe(since);

    await buildQueue.remove(blogID, "/a.txt");
    expect(await buildQueue.next(blogID, 10)).toEqual(["/b.txt"]);
    expect([...(await buildQueue.has(blogID, ["/a.txt", "/b.txt"]))]).toEqual([
      "/b.txt",
    ]);
  });

  it("sets the alarm due now when paths are queued", async function () {
    const before = Date.now();

    await buildQueue.add(this.blog.id, ["/a.txt"]);

    const due = await buildQueue.alarm.when(this.blog.id);
    expect(due).toBeGreaterThanOrEqual(before);
    expect(due).toBeLessThanOrEqual(Date.now());
  });

  it("builds a slice, removing each path, and forgets when the queue began once it is empty", async function () {
    const blogID = this.blog.id;
    const folder = fakeFolder();

    await buildQueue.add(blogID, ["/a.txt", "/b.txt"]);
    // Queued without the lock: moved into the queue by the slice
    await buildQueue.queueUnlocked(blogID, ["/c.txt"]);

    const result = await buildQueue.buildSlice(blogID, folder);

    expect(folder.built.sort()).toEqual(["/a.txt", "/b.txt", "/c.txt"]);
    expect(result).toEqual({ built: 3, remaining: 0, wanted: false });
    expect(await buildQueue.size(blogID)).toBe(0);
    expect(await buildQueue.since(blogID)).toBe(null);
  });

  it("stops a slice after its number of files", async function () {
    const blogID = this.blog.id;
    const paths = Array.from({ length: 10 }, (_, i) => "/f" + i + ".txt");
    const folder = fakeFolder();

    await buildQueue.add(blogID, paths);

    const result = await buildQueue.buildSlice(blogID, folder, { files: 3 });

    expect(folder.built).toEqual(paths.slice(0, 3));
    expect(result).toEqual({ built: 3, remaining: 7, wanted: false });
    expect(await buildQueue.next(blogID, 10)).toEqual(paths.slice(3));
    expect(await buildQueue.since(blogID)).not.toBe(null);
  });

  it("starts nothing more once the process is draining for a deploy", async function () {
    const blogID = this.blog.id;
    const drain = require("../../helper/drain");
    const paths = Array.from({ length: 10 }, (_, i) => "/f" + i + ".txt");
    let draining = false;
    spyOn(drain, "isDraining").and.callFake(() => draining);
    // The deploy begins while the first file builds
    const folder = fakeFolder(async () => {
      draining = true;
    });

    await buildQueue.add(blogID, paths);

    const result = await buildQueue.buildSlice(blogID, folder, {
      first: ["/f0.txt", "/f1.txt"],
    });

    expect(folder.built).toEqual(["/f0.txt"]);
    expect(result.remaining).toBe(9);
    expect(await buildQueue.next(blogID, 10)).toEqual(paths.slice(1));
  });

  it("stops a slice when someone else wants the lock, but builds the paths asked for first", async function () {
    const blogID = this.blog.id;
    const paths = Array.from({ length: 10 }, (_, i) => "/f" + i + ".txt");
    // The first build finds that a webhook wants the lock
    const folder = fakeFolder(async (path) => {
      if (path === "/f9.txt") await folderLock.want(blogID);
    });

    await buildQueue.add(blogID, paths);

    const result = await buildQueue.buildSlice(blogID, folder, {
      first: ["/f9.txt", "/f8.txt"],
    });

    expect(folder.built).toEqual(["/f9.txt", "/f8.txt"]);
    expect(result).toEqual({ built: 2, remaining: 8, wanted: true });
    expect(await buildQueue.next(blogID, 10)).toEqual(paths.slice(0, 8));
  });

  describe("with another blog's slice", function () {
    const progress = require("../progress");
    const otherID = "blog_build_queue_other";

    afterEach(async function () {
      await buildQueue.clear(otherID);
      await buildQueue.alarm.cancel(otherID);
      await folderLock.clearWanted(otherID);
      await progress.clear(otherID);
      await progress.clear(this.blog.id);
    });

    it("builds both at once, within the process's builds", async function () {
      const blogIDs = [this.blog.id, otherID];
      const paths = Array.from({ length: 8 }, (_, i) => "/f" + i + ".txt");
      const inFlight = { [blogIDs[0]]: 0, [blogIDs[1]]: 0 };
      let most = 0;
      let overlapped = false;

      const folders = blogIDs.map((blogID) =>
        fakeFolder(async () => {
          inFlight[blogID]++;
          const total = inFlight[blogIDs[0]] + inFlight[blogIDs[1]];
          most = Math.max(most, total);
          if (inFlight[blogIDs[0]] && inFlight[blogIDs[1]]) overlapped = true;
          await new Promise((resolve) => setTimeout(resolve, 20));
          inFlight[blogID]--;
        })
      );

      for (const blogID of blogIDs) await buildQueue.add(blogID, paths);

      const results = await Promise.all(
        blogIDs.map((blogID, i) => buildQueue.buildSlice(blogID, folders[i]))
      );

      for (const [i, result] of results.entries()) {
        expect(result).toEqual({ built: 8, remaining: 0, wanted: false });
        expect(folders[i].built.slice().sort()).toEqual(paths);
      }
      expect(most).toBe(buildQueue.PROCESS_BUILDS);
      expect(overlapped).toBe(true);
    });

    it("stops waiting for a build once the process is draining", async function () {
      const drain = require("../../helper/drain");
      const blogID = this.blog.id;
      const paths = Array.from({ length: 8 }, (_, i) => "/f" + i + ".txt");
      let draining = false;
      let release;
      const gate = new Promise((resolve) => (release = resolve));
      spyOn(drain, "isDraining").and.callFake(() => draining);

      // This blog's slice takes every one of the process's builds
      const busy = fakeFolder(() => gate);
      await buildQueue.add(blogID, paths);
      const first = buildQueue.buildSlice(blogID, busy);

      for (let i = 0; i < 200 && busy.built.length < 4; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(busy.built.length).toBe(buildQueue.PROCESS_BUILDS);

      // The other waits for one, until the deploy begins
      const waiting = fakeFolder();
      await buildQueue.add(otherID, ["/a.txt", "/b.txt"]);
      const second = buildQueue.buildSlice(otherID, waiting);
      draining = true;

      expect(await second).toEqual({ built: 0, remaining: 2, wanted: false });
      expect(waiting.built).toEqual([]);

      release();
      expect(await first).toEqual({ built: 4, remaining: 4, wanted: false });
    });
  });

  it("leaves the rest queued and throws when Redis is unavailable", async function () {
    const blogID = this.blog.id;
    class ClientOfflineError extends Error {}
    const err = new ClientOfflineError("Redis down");
    const folder = fakeFolder(async (path) => {
      if (path === "/a.txt") throw err;
    });

    await buildQueue.add(blogID, ["/a.txt", "/b.txt", "/c.txt", "/d.txt"]);
    await buildQueue.add(blogID, ["/e.txt", "/f.txt"]);

    await expectAsync(buildQueue.buildSlice(blogID, folder)).toBeRejectedWith(
      err
    );

    // Nothing starts after the failure, and the failed path stays queued
    expect(folder.built).toEqual(["/a.txt"]);
    expect(await buildQueue.size(blogID)).toBe(6);
  });

  it("resumes the paths a killed slice left, under the folder lock", async function () {
    const blogID = this.blog.id;

    // Written and queued by a sync whose slice a deploy killed
    await this.blog.write({ path: "/one.txt", content: "Title: One" });
    await this.blog.write({ path: "/two.txt", content: "Title: Two" });
    await buildQueue.add(blogID, ["/one.txt", "/two.txt"]);

    await buildQueue.run(blogID);

    for (const path of ["/one.txt", "/two.txt"]) {
      const entry = await Entry.get(blogID, path);
      expect(entry && !entry.deleted).toBe(true);
    }
    expect(await buildQueue.size(blogID)).toBe(0);
    expect(await buildQueue.since(blogID)).toBe(null);
  });

  it("waits while the folder is locked", async function () {
    const blogID = this.blog.id;

    await this.blog.write({ path: "/one.txt", content: "Title: One" });
    await buildQueue.add(blogID, ["/one.txt"]);

    const lock = await folderLock.lock(blogID);
    const before = Date.now();

    try {
      await buildQueue.run(blogID);
    } finally {
      await lock.release();
    }

    expect(await Entry.get(blogID, "/one.txt")).toBeFalsy();
    expect(await buildQueue.size(blogID)).toBe(1);
    expect(await buildQueue.alarm.when(blogID)).toBeGreaterThanOrEqual(
      before + buildQueue.RETRY_MS
    );
  });

  it("drops the queue of a blog that can no longer sync", async function () {
    const blogID = "blog_build_queue_gone";

    await buildQueue.add(blogID, ["/one.txt"]);
    await buildQueue.run(blogID);

    expect(await buildQueue.size(blogID)).toBe(0);
    expect(await client.exists(buildQueue.queueKey(blogID))).toBe(0);
    await buildQueue.alarm.cancel(blogID);
  });
});
