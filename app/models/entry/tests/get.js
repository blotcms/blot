describe("entry.get", function () {
  require("./setup")();

  const get = require("../get");
  const redis = require("models/client");

  const original = get.BATCH_SIZE;
  const paths = ["/a.txt", "/b.txt", "/c.txt", "/d.txt", "/e.txt"];

  const getMany = function (blogID, ids) {
    return get(blogID, ids).then(
      function (entries) {
        return { entries: entries };
      },
      function (err) {
        return { err: err };
      }
    );
  };

  afterEach(function () {
    get.BATCH_SIZE = original;
  });

  it("reads entries in batches, preserving order and skipping missing ones", async function () {
    for (const path of paths) await this.set(path, "Hello from " + path);

    get.BATCH_SIZE = 2;
    spyOn(redis, "mGet").and.callThrough();

    const ids = [
      "/a.txt",
      "/b.txt",
      "/missing.txt",
      "/c.txt",
      "/d.txt",
      "/e.txt",
    ];
    const result = await getMany(this.blog.id, ids);

    expect(redis.mGet).toHaveBeenCalledTimes(3);
    expect(result.err).toBeUndefined();
    expect(result.entries.map((entry) => entry.path)).toEqual(paths);
  });

  it("yields to the event loop between batches", async function () {
    get.BATCH_SIZE = 2;

    // Each fake read resolves in a microtask, so without a macrotask hop
    // between batches every read would finish before the setImmediate
    // scheduled here ran.
    const events = [];
    spyOn(redis, "mGet").and.callFake(function (keys) {
      events.push("mGet");
      return Promise.resolve(
        keys.map(function () {
          return null;
        })
      );
    });
    setImmediate(function () {
      events.push("other work");
    });

    await getMany(this.blog.id, paths);

    expect(events).toEqual(["mGet", "other work", "mGet", "mGet"]);
  });

  it("rejects with the error if any batch fails", async function () {
    for (const path of paths) await this.set(path, "Hello from " + path);

    get.BATCH_SIZE = 2;
    let calls = 0;
    const mGet = redis.mGet.bind(redis);
    spyOn(console, "error");
    spyOn(redis, "mGet").and.callFake(function (keys) {
      return ++calls === 2 ? Promise.reject(new Error("boom")) : mGet(keys);
    });

    const result = await getMany(this.blog.id, paths);

    expect(result.entries).toBeUndefined();
    expect(result.err.message).toEqual("boom");
  });

  it("rejects with the error for a single path too", async function () {
    spyOn(console, "error");
    const mGet = spyOn(redis, "mGet").and.callFake(() =>
      Promise.reject(new Error("boom"))
    );

    let error;

    try {
      await get(this.blog.id, "/a.txt");
    } catch (err) {
      error = err;
    }

    mGet.and.callThrough();

    expect(error.message).toEqual("boom");
  });

  it("resolves an empty list for an empty list of ids", async function () {
    expect(await get(this.blog.id, [])).toEqual([]);
  });

  it("still resolves a single path to one entry, or nothing", async function () {
    await this.set("/a.txt", "Hello");

    const found = await this.get("/a.txt");
    const missing = await this.get("/missing.txt");

    expect(found.path).toEqual("/a.txt");
    expect(missing).toBeUndefined();
  });
});
