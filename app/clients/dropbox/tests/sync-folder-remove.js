describe("dropbox sync of a removed folder", function () {
  const storage = require("../../../storage/folder");
  const syncPath = require.resolve("../sync");
  const lockPath = require.resolve("../../../sync");
  const createClientPath = require.resolve("../util/createClient");
  const databasePath = require.resolve("../database");
  const deltaPath = require.resolve("../delta");
  const paths = [syncPath, lockPath, createClientPath, databasePath, deltaPath];
  const originals = {};

  global.test.blog();

  beforeEach(function () {
    paths.forEach((path) => (originals[path] = require.cache[path]));
  });

  afterEach(function () {
    paths.forEach((path) => {
      if (originals[path]) require.cache[path] = originals[path];
      else delete require.cache[path];
    });
  });

  // Runs the webhook sync against one page of changes, and returns the
  // folder calls in order
  async function run(blog, entries) {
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
          if (calls++) return { entries: [], cursor: "end", has_more: false };
          return { entries, cursor: "new", has_more: false };
        };
      },
    };
    delete require.cache[syncPath];
    const sync = require("../sync");
    await sync(blog);
    return events;
  }

  // Dropbox reports a removed folder as one deleted entry, and gives only its
  // last part in the right case
  it("queues every path that was inside the folder, after the folder", async function () {
    await test.folder.writeFiles(this.blog.id, {
      "/Posts/Photos/one.md": "One",
      "/Posts/Photos/sub/two.md": "Two",
      "/Posts/kept.md": "Kept",
    });

    const events = await run(this.blog, [
      {
        ".tag": "deleted",
        name: "Photos",
        relative_path: "posts/Photos",
        path_display: "/posts/Photos",
      },
    ]);

    expect(events[0]).toEqual("expect 1");
    expect(events[1]).toEqual("expect 4");
    expect(events[2]).toEqual("queue Posts/Photos");
    expect(events.slice(3).sort()).toEqual(
      [
        "queue /Posts/Photos/one.md",
        "queue /Posts/Photos/sub",
        "queue /Posts/Photos/sub/two.md",
      ].sort()
    );
    expect(events.indexOf("queue /Posts/Photos/sub")).toBeLessThan(
      events.indexOf("queue /Posts/Photos/sub/two.md")
    );

    expect(await storage.exists(this.blog.id, "/Posts/Photos")).toBe(false);
    expect(await storage.exists(this.blog.id, "/Posts/kept.md")).toBe(true);
  });

  it("queues only the path of a removed file", async function () {
    await test.folder.writeFiles(this.blog.id, { "/a.md": "A" });

    const events = await run(this.blog, [
      { ".tag": "deleted", name: "a.md", relative_path: "a.md" },
    ]);

    expect(events).toEqual(["expect 1", "queue a.md"]);
    expect(await storage.exists(this.blog.id, "/a.md")).toBe(false);
  });
});
