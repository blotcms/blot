// write() puts a file in OneDrive before it puts it in Blot's folder: a
// process killed between the two must leave a file OneDrive has (which the
// next sync downloads), never one only Blot has (which the next resync
// removes). The item Graph returns goes into the item map first, so the
// delta echoing the upload finds nothing to do.
describe("onedrive write order", function () {
  const folder = require("../../../storage/folder");
  const guard = require("../../../storage/folder/guard");

  const writePath = require.resolve("../write");
  const databasePath = require.resolve("../database");
  const itemsPath = require.resolve("../items");
  const graphPath = require.resolve("../util/graph");
  const paths = [writePath, databasePath, itemsPath, graphPath];
  const originals = {};

  let events, upload;

  beforeEach(function () {
    events = [];
    paths.forEach((path) => (originals[path] = require.cache[path]));

    upload = async (parentID, relativePath, body) => {
      events.push(["upload", parentID, relativePath, body.toString()]);
      return {
        id: "item1",
        name: "post.txt",
        parentReference: { id: parentID },
        file: { hashes: { quickXorHash: "hash" } },
        size: body.length,
      };
    };

    require.cache[databasePath] = {
      exports: {
        get: async () => ({ folder_id: "root", error_code: 0 }),
        set: async () => {},
        setError: async () => {},
      },
    };
    require.cache[itemsPath] = {
      exports: {
        save: async (blogID, changed, removed) =>
          events.push(["items", [...changed], removed]),
      },
    };
    require.cache[graphPath] = {
      exports: async () => ({
        upload: (...args) => upload(...args),
      }),
    };

    delete require.cache[writePath];

    spyOn(folder, "write").and.callFake(async (blogID, path, contents) => {
      events.push(["local", path, contents.toString()]);
    });
  });

  afterEach(function () {
    paths.forEach((path) => {
      if (originals[path]) require.cache[path] = originals[path];
      else delete require.cache[path];
    });
  });

  it("uploads, records the item, then writes Blot's folder", async function () {
    const write = require("../write");
    await write("blog_order", "/post.txt", "Hello");
    expect(events).toEqual([
      ["upload", "root", "post.txt", "Hello"],
      ["items", [["item1", { n: "post.txt", p: "root", h: "hash", s: 5 }]], []],
      ["local", "/post.txt", "Hello"],
    ]);
  });

  it("leaves Blot's folder alone when the upload fails", async function () {
    upload = async () => {
      // A 400 isn't retried, so the spec doesn't wait out the backoff
      const err = new Error("invalidRequest");
      err.status = 400;
      throw err;
    };
    const write = require("../write");
    await expectAsync(write("blog_order", "/post.txt", "Hello")).toBeRejected();
    expect(events).toEqual([]);
  });

  it("uploads nothing once a disconnect has stopped the sync", async function () {
    const write = require("../write");
    const controller = new AbortController();
    const reason = new Error("Sync stopped");
    reason.code = "ECANCELED";
    controller.abort(reason);

    await expectAsync(
      guard.run("blog_order", controller.signal, () =>
        write("blog_order", "/post.txt", "Hello")
      )
    ).toBeRejected();
    expect(events).toEqual([]);
  });

  it("refuses an ignored file", async function () {
    const write = require("../write");
    await expectAsync(write("blog_order", "/.DS_Store", "x")).toBeRejected();
    expect(events).toEqual([]);
  });
});
