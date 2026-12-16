describe("dropbox sync transfer total", function () {
  const syncPath = require.resolve("../sync");
  const lockPath = require.resolve("../../../sync");
  const createClientPath = require.resolve("../util/createClient");
  const databasePath = require.resolve("../database");
  const deltaPath = require.resolve("../delta");
  const paths = [syncPath, lockPath, createClientPath, databasePath, deltaPath];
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

  // Deletions, so nothing is downloaded from the stub client (as in
  // sync-delta-calls.js): each still gets exactly one queue call
  function entries(n, prefix) {
    return Array.from({ length: n }, (_, i) => ({
      ".tag": "deleted",
      name: prefix + i,
      relative_path: prefix + i,
    }));
  }

  // pages: what delta returns in turn. count: the stub for delta.count.
  // Returns the folder calls in order.
  async function run(pages, count) {
    const events = [];
    require.cache[lockPath] = {
      exports: async function (_blogID, fn) {
        return fn({
          signal: new AbortController().signal,
          log: function () {},
          status: function () {},
          update: async () => {},
          queue: async (path) => events.push("queue " + path),
          expect: async (n) => events.push("expect " + n),
          expectMore: async () => {},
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
    let counts = 0;
    require.cache[deltaPath] = {
      exports: function () {
        const delta = async function () {
          const page = pages[calls++];
          if (!page) return { entries: [], cursor: "end", has_more: false };
          return page;
        };
        delta.count = async function (cursor) {
          counts++;
          events.push("count from " + cursor);
          return count(cursor);
        };
        return delta;
      },
    };
    delete require.cache[syncPath];
    const sync = require("../sync");
    await sync({ id: "blog_synctotal" });
    return { events, counts };
  }

  it("sets the total before the first queue when a change has more pages", async function () {
    const { events } = await run(
      [
        { entries: entries(3, "a"), cursor: "c1", has_more: true },
        { entries: entries(2, "b"), cursor: "c2", has_more: false },
      ],
      async () => 2
    );
    expect(events.slice(0, 3)).toEqual([
      "count from c1",
      "expect 5",
      "queue a0",
    ]);
    expect(events.filter((e) => e.startsWith("expect"))).toEqual(["expect 5"]);
  });

  it("sets the total from the page itself for a one-page change", async function () {
    const { events, counts } = await run(
      [{ entries: entries(25, "a"), cursor: "c1", has_more: false }],
      async () => 0
    );
    expect(counts).toEqual(0);
    expect(events.slice(0, 2)).toEqual(["expect 25", "queue a0"]);
    expect(events.filter((e) => e.startsWith("expect"))).toEqual(["expect 25"]);
  });

  it("raises the total when a page is bigger than counted", async function () {
    const { events } = await run(
      [
        { entries: entries(3, "a"), cursor: "c1", has_more: true },
        { entries: entries(4, "b"), cursor: "c2", has_more: false },
      ],
      async () => 2
    );
    expect(events.filter((e) => e.startsWith("expect"))).toEqual([
      "expect 5",
      "expect 7",
    ]);
    expect(events.indexOf("expect 7")).toBeLessThan(events.indexOf("queue b0"));
  });

  it("still syncs when counting fails", async function () {
    const { events } = await run(
      [
        { entries: entries(2, "a"), cursor: "c1", has_more: true },
        { entries: entries(2, "b"), cursor: "c2", has_more: false },
      ],
      async () => {
        throw new Error("Failed to fetch changes from Dropbox");
      }
    );
    expect(events.filter((e) => e.startsWith("queue"))).toEqual([
      "queue a0",
      "queue a1",
      "queue b0",
      "queue b1",
    ]);
    expect(events.filter((e) => e.startsWith("expect"))).toEqual([]);
  });
});

describe("dropbox delta count", function () {
  const Delta = require("../delta");

  it("counts the changes on the following pages, scoped like delta", async function () {
    const pages = {
      c1: {
        entries: [
          { path_display: "/Blog/a.txt" },
          { path_display: "/Other/b.txt" },
          { path_display: "/Blog/.DS_Store" },
        ],
        cursor: "c2",
        has_more: true,
      },
      c2: {
        entries: [{ path_display: "/blog/c.txt" }],
        cursor: "c3",
        has_more: false,
      },
    };
    const asked = [];
    const client = {
      filesListFolderContinue: async ({ cursor }) => {
        asked.push(cursor);
        return { result: pages[cursor] };
      },
    };
    const delta = new Delta(client, "id:x", "blog_deltacount");
    expect(await delta.count("c1", "/Blog")).toEqual(2);
    expect(asked).toEqual(["c1", "c2"]);
  });

  it("stops between pages once the signal aborts", async function () {
    const controller = new AbortController();
    const client = {
      filesListFolderContinue: async () => {
        controller.abort();
        return { result: { entries: [], cursor: "next", has_more: true } };
      },
    };
    const delta = new Delta(client, "", "blog_deltacount");
    let error;
    try {
      await delta.count("c1", "", controller.signal);
    } catch (err) {
      error = err;
    }
    expect(error).toBeDefined();
  });
});
