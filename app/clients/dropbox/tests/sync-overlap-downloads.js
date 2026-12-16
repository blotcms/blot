// Downloads run a few at a time, with the writes into the folder one at a
// time, and each file is queued to build (folder.queue) once its download has
// finished, in the order of the changes.
describe("dropbox sync/index overlapping downloads", function () {
  const syncPath = require.resolve("../sync");
  const lockPath = require.resolve("../../../sync");
  const createClientPath = require.resolve("../util/createClient");
  const databasePath = require.resolve("../database");
  const deltaPath = require.resolve("../delta");
  const downloadPath = require.resolve("../util/download");
  const paths = [
    syncPath,
    lockPath,
    createClientPath,
    databasePath,
    deltaPath,
    downloadPath,
  ];
  const originals = {};

  beforeEach(function () {
    paths.forEach((path) => (originals[path] = require.cache[path]));
  });

  afterEach(function () {
    paths.forEach((path) => {
      if (originals[path]) require.cache[path] = originals[path];
      else delete require.cache[path];
    });
  });

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function until(condition) {
    const deadline = Date.now() + 5000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error("Timed out waiting");
      await wait(2);
    }
  }

  const files = (count) =>
    Array.from({ length: count }, (_, i) => ({
      ".tag": "file",
      name: "f" + i + ".txt",
      path_display: "/f" + i + ".txt",
      relative_path: "f" + i + ".txt",
      size: 1,
    }));

  // download(source, options) and queue(path) are the stubs under test; the
  // sync resolves (or rejects) with their record in `events`
  function run({ entries, download, queue }) {
    const events = [];

    require.cache[lockPath] = {
      exports: async function (_blogID, fn) {
        return fn({
          signal: new AbortController().signal,
          log: function () {},
          status: function () {},
          queue: async (path) => {
            events.push("queue " + path);
            if (queue) await queue(path);
          },
          expect: async () => {},
        });
      },
    };
    require.cache[createClientPath] = {
      exports: async () => ({
        error: null,
        client: {},
        account: { folder_id: "", cursor: "old", error_code: 0 },
      }),
    };
    require.cache[databasePath] = { exports: { set: async () => {} } };
    let calls = 0;
    require.cache[deltaPath] = {
      exports: function () {
        return async function () {
          return {
            entries: calls++ === 0 ? entries : [],
            cursor: "new",
            has_more: false,
          };
        };
      },
    };
    require.cache[downloadPath] = {
      exports: async function (_client, source, _blogID, _dest, options) {
        events.push("download start " + source);
        await download(source, options);
        events.push("download end " + source);
      },
    };
    delete require.cache[syncPath];
    const sync = require("../sync");
    return { events, done: sync({ id: "blog_overlapdownloads" }) };
  }

  it("queues each file once its download has finished, in order", async function () {
    let releaseFirst;
    const firstDownload = new Promise((resolve) => (releaseFirst = resolve));
    const { events, done } = run({
      entries: files(3),
      download: async (source) => {
        if (source === "/f0.txt") await firstDownload;
        else await wait(1);
      },
    });

    // The later downloads finish while the first is held open, but nothing
    // is queued before it
    await until(() => events.includes("download end /f2.txt"));
    expect(events.filter((e) => e.startsWith("queue"))).toEqual([]);

    releaseFirst();
    await done;

    const queued = events.filter((e) => e.startsWith("queue"));
    expect(queued).toEqual(["queue f0.txt", "queue f1.txt", "queue f2.txt"]);
    for (const name of ["f0", "f1", "f2"]) {
      expect(events.indexOf("queue " + name + ".txt")).toBeGreaterThan(
        events.indexOf("download end /" + name + ".txt")
      );
    }
  });

  it("downloads at most 4 files at once", async function () {
    let running = 0;
    let most = 0;

    const { done } = run({
      entries: files(10),
      download: async () => {
        most = Math.max(most, ++running);
        await wait(15);
        running--;
      },
    });
    await done;

    expect(most).toBe(4);
  });

  it("never overlaps writes into the folder", async function () {
    let writing = 0;
    let overlapped = false;
    let writes = 0;

    const { done } = run({
      entries: files(8),
      download: async (_source, options) => {
        await wait(5);
        await options.publish(async () => {
          if (++writing > 1) overlapped = true;
          await wait(3);
          writing--;
          writes++;
        });
      },
    });
    await done;

    expect(writes).toBe(8);
    expect(overlapped).toBe(false);
  });

  it("waits for running downloads before a throw from the loop propagates", async function () {
    let running = 0;
    // A Redis outage is recognised by its constructor's name
    // (helper/redisUnavailable), so the spec throws one of that class
    class ClientOfflineError extends Error {}
    const err = new ClientOfflineError("Redis down");

    const { done } = run({
      entries: files(6),
      download: async () => {
        running++;
        await wait(60);
        running--;
      },
      queue: async () => {
        throw err;
      },
    });

    await expectAsync(done).toBeRejectedWith(err);
    expect(running).toBe(0);
  });
});
