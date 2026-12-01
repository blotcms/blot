// The progress bars of a large sync or build read the blog's sync:progress
// hash, which a sync (while it queues paths) and the build queue's slices
// (while they build them) keep up to date.
describe("sync progress", function () {
  const progress = require("../progress");
  const buildQueue = require("../buildQueue");
  const client = require("models/client");
  const redisSubscriber = require("helper/redisSubscriber");

  global.test.timeout(60 * 1000);
  global.test.blog();

  afterEach(async function () {
    await progress.clear(this.blog.id);
    await buildQueue.clear(this.blog.id);
    await buildQueue.alarm.cancel(this.blog.id);
  });

  function fakeFolder() {
    return {
      signal: new AbortController().signal,
      log: function () {},
      update: async function () {},
    };
  }

  it("shows nothing for a handful of paths", async function () {
    const blogID = this.blog.id;

    await progress.syncing(blogID, progress.THRESHOLD, 1000, 5000);
    expect(await progress.get(blogID)).toBe(null);

    expect(
      await progress.building(blogID, {
        done: 5,
        total: progress.THRESHOLD,
        startedAt: 1000,
      })
    ).toBe(false);
    expect(await progress.get(blogID)).toBe(null);
  });

  it("counts the paths a sync has queued, with no total", async function () {
    const blogID = this.blog.id;

    await progress.syncing(blogID, progress.THRESHOLD + 1, 1000, 5000);

    expect(await progress.get(blogID)).toEqual({
      phase: "syncing",
      done: progress.THRESHOLD + 1,
      startedAt: 1000,
      build: null,
    });
    expect(await client.ttl(progress.key(blogID))).toBeGreaterThan(3500);
  });

  it("writes at most once a second", async function () {
    const blogID = this.blog.id;

    await progress.syncing(blogID, 30, 1000, 5000);
    await progress.syncing(blogID, 40, 1000, 5500);
    expect((await progress.get(blogID)).done).toBe(30);

    await progress.syncing(blogID, 50, 1000, 5000 + progress.THROTTLE_MS);
    expect((await progress.get(blogID)).done).toBe(50);

    // The end of a slice is written whatever the time
    await progress.building(
      blogID,
      { done: 5, total: 60, startedAt: 1000 },
      { force: true, now: 5000 + progress.THROTTLE_MS + 1 }
    );
    expect(await progress.get(blogID)).toEqual({
      phase: "building",
      done: 5,
      total: 60,
      startedAt: 1000,
    });
  });

  it("publishes each change, and its end, on the status channel", async function () {
    const blogID = this.blog.id;
    const messages = [];
    const subscription = redisSubscriber({
      channel: "sync:status:" + blogID,
      onMessage: (message) => messages.push(message),
      onError: () => {},
    });

    try {
      await subscription.setupPromise;

      await progress.syncing(blogID, 30, 1000, 5000);
      await progress.clear(blogID);
      // Nothing to end now
      await progress.clear(blogID);

      const deadline = Date.now() + 5000;
      while (messages.length < 2 && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 20));
      // Time for a message which should not come
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      await subscription.cleanup();
    }

    expect(messages).toEqual([
      'progress:{"phase":"syncing","done":30,"startedAt":1000}',
      "progress:null",
    ]);
  });

  it("describes what to show", function () {
    const start = 1000;

    expect(
      progress.forPage({ phase: "syncing", done: 340, startedAt: start })
    ).toEqual({
      indeterminate: true,
      label: "Syncing changes — 340 files so far",
    });

    // No estimate in the first 10 s, nor before 10 files
    expect(
      progress.forPage(
        { phase: "building", done: 37, total: 512, startedAt: start },
        start + 9000
      ).label
    ).toBe("Building posts — 37 of 512");
    expect(
      progress.forPage(
        { phase: "building", done: 9, total: 512, startedAt: start },
        start + 60000
      ).label
    ).toBe("Building posts — 9 of 512");

    // 37 files in 60 s leave 475 files: about 13 min
    expect(
      progress.forPage(
        { phase: "building", done: 37, total: 512, startedAt: start },
        start + 60000
      )
    ).toEqual({
      indeterminate: false,
      value: 37,
      max: 512,
      label: "Building posts — 37 of 512, about 13 min left",
    });

    expect(progress.forPage(null)).toBe(null);
  });

  it("follows a backlog across the build queue's slices and clears when it empties", async function () {
    const blogID = this.blog.id;
    const paths = [];

    for (let i = 0; i < 30; i++) paths.push("/post-" + i + ".txt");
    await buildQueue.add(blogID, paths);

    const first = await buildQueue.buildSlice(blogID, fakeFolder(), {
      files: 25,
    });
    expect(first.remaining).toBe(5);

    const shown = await progress.get(blogID);
    expect(shown.phase).toBe("building");
    expect(shown.done).toBe(25);
    expect(shown.total).toBe(30);

    // The next slice carries on from the same count and start
    const second = await buildQueue.buildSlice(blogID, fakeFolder());
    expect(second.remaining).toBe(0);
    expect(await progress.get(blogID)).toBe(null);
  });

  it("keeps the build's count while a sync mirrors more into the folder", async function () {
    const blogID = this.blog.id;

    await progress.building(
      blogID,
      { done: 200, total: 500, startedAt: 1000 },
      { force: true }
    );
    await progress.syncing(blogID, 21, 2000, Date.now() + 5000);

    // The mirroring shows, with the build kept beside it
    expect(await progress.get(blogID)).toEqual({
      phase: "syncing",
      done: 21,
      startedAt: 2000,
      build: { done: 200, total: 500, startedAt: 1000 },
    });

    // The build carries on from 200, with the same start
    const paths = [];
    for (let i = 0; i < 40; i++) paths.push("/post-" + i + ".txt");
    await buildQueue.add(blogID, paths);
    await buildQueue.buildSlice(blogID, fakeFolder(), { files: 25 });

    expect(await progress.get(blogID)).toEqual({
      phase: "building",
      done: 225,
      total: 240,
      startedAt: 1000,
    });
  });

  it("shows no bar while a small backlog builds", async function () {
    const blogID = this.blog.id;

    await buildQueue.add(blogID, ["/a.txt", "/b.txt", "/c.txt"]);
    await buildQueue.buildSlice(blogID, fakeFolder(), { files: 2 });

    expect(await progress.get(blogID)).toBe(null);
  });

  it("replaces a sync's count with the build's, and clears it when little is left", async function () {
    const blogID = this.blog.id;

    await progress.syncing(blogID, 30, 1000, 5000);
    await buildQueue.add(blogID, ["/a.txt", "/b.txt"]);
    await buildQueue.buildSlice(blogID, fakeFolder(), { files: 1 });

    expect(await progress.get(blogID)).toBe(null);
  });
});
