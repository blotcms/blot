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

  // Queues n paths as a sync does, a second apart so each is written
  async function queueMany(blogID, n, start = 5000) {
    for (let i = 0; i < n; i++)
      await progress.syncing(blogID, { now: start + i * progress.THROTTLE_MS });
  }

  function fakeFolder() {
    return {
      signal: new AbortController().signal,
      log: function () {},
      update: async function () {},
    };
  }

  it("shows nothing for a handful of paths", async function () {
    const blogID = this.blog.id;

    await queueMany(blogID, progress.THRESHOLD);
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

    await queueMany(blogID, progress.THRESHOLD + 1, 1000);

    expect(await progress.get(blogID)).toEqual({
      phase: "syncing",
      done: progress.THRESHOLD + 1,
      startedAt: 1000,
      syncAt: 1000 + progress.THRESHOLD * progress.THROTTLE_MS,
      build: null,
    });
    expect(await client.ttl(progress.key(blogID))).toBeGreaterThan(3500);
  });

  it("shows a determinate bar when the client gave a total, from the first path", async function () {
    const blogID = this.blog.id;

    await progress.expect(blogID, 5000, { now: 1000 });
    await progress.syncing(blogID, { now: 3000 });

    const state = await progress.get(blogID);
    expect(state.phase).toBe("syncing");
    expect(state.done).toBe(1);
    expect(state.total).toBe(5000);
    expect(progress.forPage(state)).toEqual({
      indeterminate: false,
      value: 1,
      max: 5000,
      label: "Syncing changes — 1 of 5,000",
    });
  });

  it("never shows more done than the total", async function () {
    const blogID = this.blog.id;

    await progress.expect(blogID, 25, { now: 1000 });
    await queueMany(blogID, 30);

    const state = await progress.get(blogID);
    expect(state.done).toBe(30);
    expect(state.total).toBe(30);
  });

  it("only raises the total", async function () {
    const blogID = this.blog.id;

    await progress.expect(blogID, 100, { now: 1000 });
    await progress.expect(blogID, 50, { now: 1000 });
    expect((await progress.read(blogID)).total).toBe(100);

    await progress.expectMore(blogID, 40, { now: 1000 });
    expect((await progress.read(blogID)).total).toBe(140);
  });

  it("keeps counting across separate syncs, and ends when building starts", async function () {
    const blogID = this.blog.id;

    // Two syncs, each its own lock, each with 15 paths: neither passes the
    // threshold alone
    await queueMany(blogID, 15, 1000);
    expect(await progress.get(blogID)).toBe(null);
    await queueMany(blogID, 15, 100000);

    const state = await progress.get(blogID);
    expect(state.phase).toBe("syncing");
    expect(state.done).toBe(30);

    // A slice starting ends the transfer
    await buildQueue.add(blogID, ["/a.txt"]);
    await buildQueue.buildSlice(blogID, fakeFolder());
    expect(await progress.get(blogID)).toBe(null);
    expect(await progress.read(blogID)).toBe(null);
  });

  it("carries on across slices while the client expects more, until it goes quiet", async function () {
    const blogID = this.blog.id;
    const now = Date.now();

    await progress.expect(blogID, 100, { now });
    await progress.syncing(blogID, { now });

    expect(
      await progress.endSyncing(blogID, await progress.read(blogID), now)
    ).toBe(false);
    expect((await progress.get(blogID)).done).toBe(1);

    // Nothing queued for a minute: the client gave up
    expect(
      await progress.endSyncing(
        blogID,
        await progress.read(blogID),
        now + progress.IDLE_MS
      )
    ).toBe(true);
    expect(await progress.read(blogID)).toBe(null);
  });

  it("ends at the slice a transfer which expected 30 and queued 25, once settled", async function () {
    const blogID = this.blog.id;
    const now = Date.now();

    await progress.expect(blogID, 30, { now });
    for (let i = 0; i < 25; i++) await progress.syncing(blogID, { now });

    // Still expecting more, and a path was just queued
    expect((await progress.read(blogID)).total).toBe(30);
    expect(
      await progress.endSyncing(blogID, await progress.read(blogID), now)
    ).toBe(false);

    // The sync is over: no wait for the idle minute
    await progress.settle(blogID);
    expect((await progress.read(blogID)).total).toBe(25);
    expect(
      await progress.endSyncing(blogID, await progress.read(blogID), now)
    ).toBe(true);
    expect(await progress.read(blogID)).toBe(null);
  });

  it("ends a transfer left open once it goes quiet, even with nothing queued", async function () {
    const blogID = this.blog.id;
    const now = Date.now();

    // The client expected more, then stopped: with nothing queued, no slice
    // would look at it again, so the queue's alarm is set for when it is idle
    await progress.expect(blogID, 100, { now });
    await progress.syncing(blogID, { now });
    await buildQueue.run(blogID);

    const due = await buildQueue.alarm.when(blogID);
    expect(due).toBeGreaterThan(now + progress.IDLE_MS - 1000);
    expect((await progress.read(blogID)).phase).toBe("syncing");

    // A minute later the alarm's run ends it
    await progress.clear(blogID);
    const quietSince = now - progress.IDLE_MS - 1000;
    await progress.expect(blogID, 100, { now: quietSince });
    await progress.syncing(blogID, { now: quietSince });
    await buildQueue.run(blogID);

    expect(await progress.read(blogID)).toBe(null);
  });

  it("sets the total to the count plus what the client has left, raising or lowering it", async function () {
    const blogID = this.blog.id;

    // A small batch starts no total
    await progress.expectRemaining(blogID, 3, { now: 1000 });
    expect(await progress.read(blogID)).toBe(null);

    await progress.syncing(blogID, { now: 1000 });
    await progress.expectRemaining(blogID, 99, { now: 1000 });
    expect((await progress.read(blogID)).total).toBe(100);

    // A change which needed no path: one fewer to come
    await progress.expectRemaining(blogID, 98, { now: 2000 });
    expect((await progress.read(blogID)).total).toBe(99);

    await queueMany(blogID, 10, 3000);
    await progress.expectRemaining(blogID, 100, { now: 20000 });
    expect((await progress.read(blogID)).total).toBe(111);
  });

  it("ends the transfer when the client has nothing left", async function () {
    const blogID = this.blog.id;

    await progress.expectRemaining(blogID, 50, { now: Date.now() });
    await queueMany(blogID, 30);
    expect((await progress.get(blogID)).total).toBe(50);

    // The rest turned out to need no path
    await progress.expectRemaining(blogID, 0);
    expect(await progress.read(blogID)).toBe(null);

    // Nothing was expected: counted as before
    await queueMany(blogID, 5);
    await progress.expectRemaining(blogID, 0);
    expect((await progress.read(blogID)).done).toBe(5);
  });

  it("writes at most once a second", async function () {
    const blogID = this.blog.id;

    await progress.expect(blogID, 100, { now: 5000 });
    await progress.syncing(blogID, { now: 5500 });
    await progress.syncing(blogID, { now: 5600 });
    // The count is kept for every path, the publishes are throttled
    expect((await progress.get(blogID)).done).toBe(2);

    // The end of a slice is written whatever the time, beside the transfer
    await progress.building(
      blogID,
      { done: 5, total: 60, startedAt: 1000 },
      { force: true, now: 5000 + progress.THROTTLE_MS + 1 }
    );
    expect(await progress.read(blogID)).toEqual({
      phase: "syncing",
      done: 2,
      total: 100,
      startedAt: 5000,
      syncAt: 5600,
      build: { done: 5, total: 60, startedAt: 1000 },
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

      await progress.expect(blogID, 30, { now: 1000 });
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
      'progress:{"phase":"syncing","done":0,"startedAt":1000,"total":30}',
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

    expect(
      progress.forPage({
        phase: "syncing",
        done: 340,
        total: 1200,
        startedAt: start,
      })
    ).toEqual({
      indeterminate: false,
      value: 340,
      max: 1200,
      label: "Syncing changes — 340 of 1,200",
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
    await progress.expect(blogID, 21, { now: 2000 });

    // The mirroring shows, with the build kept beside it
    expect(await progress.get(blogID)).toEqual({
      phase: "syncing",
      done: 0,
      total: 21,
      startedAt: 2000,
      syncAt: 2000,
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

  it("keeps a transfer's count steady while builds interleave, and shows the build once it ends", async function () {
    const blogID = this.blog.id;

    await progress.expect(blogID, 40, { now: 1000 });

    for (let i = 1; i <= 40; i++) {
      await progress.syncing(blogID, { now: 5000 + i * progress.THROTTLE_MS });

      // A slice builds in between, with a big backlog
      if (i % 5 === 0)
        await progress.building(
          blogID,
          { done: i, total: 300, startedAt: 1000 },
          { force: true }
        );

      const state = await progress.get(blogID);
      expect(state.phase).toBe("syncing");
      expect(state.done).toBe(i);
      expect(state.total).toBe(40);
    }

    // A small backlog beside the transfer shows nothing, and ending the
    // build's part (as the build queue does) keeps the transfer
    expect(
      await progress.building(
        blogID,
        { done: 40, total: progress.THRESHOLD },
        { force: true }
      )
    ).toBe(false);
    await progress.endBuild(blogID);
    expect((await progress.get(blogID)).done).toBe(40);

    await progress.building(
      blogID,
      { done: 45, total: 300, startedAt: 1000 },
      { force: true }
    );

    // The transfer ends: the build shows
    await progress.endSyncing(blogID, await progress.read(blogID), 1e12);
    expect(await progress.get(blogID)).toEqual({
      phase: "building",
      done: 45,
      total: 300,
      startedAt: 1000,
    });
  });

  it("keeps a transfer still expecting more when the build queue empties", async function () {
    const blogID = this.blog.id;
    const now = Date.now();

    // An iCloud transfer: 25 of 100 so far, more to come
    await progress.expect(blogID, 100, { now });
    for (let i = 0; i < 25; i++) await progress.syncing(blogID, { now });

    const paths = [];
    for (let i = 0; i < 30; i++) paths.push("/post-" + i + ".txt");
    await buildQueue.add(blogID, paths);

    const slice = await buildQueue.buildSlice(blogID, fakeFolder());
    expect(slice.remaining).toBe(0);

    const state = await progress.read(blogID);
    expect(state.phase).toBe("syncing");
    expect(state.done).toBe(25);
    expect(state.total).toBe(100);
  });

  it("shows no bar while a small backlog builds", async function () {
    const blogID = this.blog.id;

    await buildQueue.add(blogID, ["/a.txt", "/b.txt", "/c.txt"]);
    await buildQueue.buildSlice(blogID, fakeFolder(), { files: 2 });

    expect(await progress.get(blogID)).toBe(null);
  });

  it("replaces a sync's count with the build's, and clears it when little is left", async function () {
    const blogID = this.blog.id;

    await progress.expect(blogID, 30, { now: 1000 });
    await buildQueue.add(blogID, ["/a.txt", "/b.txt"]);
    await buildQueue.buildSlice(blogID, fakeFolder(), { files: 1 });

    expect(await progress.get(blogID)).toBe(null);
  });
});
