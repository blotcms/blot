describe("dropbox sync when Redis is unavailable", function () {
  // Real folder lock, real sync/update, real Entry model. Only the Dropbox
  // API and the Dropbox account row are faked, so the spec can show what
  // happens to a change when the database refuses the write: the cursor stays
  // where it was, and the next sync fetches and applies the same change.
  const folder = require("../../../storage/folder");
  const Entry = require("../../../models/entry");
  const buildQueue = require("../../../sync/buildQueue");
  const { SimpleError } = require("redis");
  const {
    isRedisUnavailableError,
  } = require("../../../helper/redisUnavailable");

  const syncPath = require.resolve("../sync");
  const createClientPath = require.resolve("../util/createClient");
  const databasePath = require.resolve("../database");
  // persistError.js binds ../database once at load, see
  // sync-transfer-incomplete.js
  const persistErrorPath = require.resolve("../util/persistError");
  const modulePaths = [
    createClientPath,
    databasePath,
    persistErrorPath,
    syncPath,
  ];

  global.test.timeout(30 * 1000);
  global.test.blog();

  const originals = {};
  const path = "/hello.txt";
  const contents = "Hello, world";
  let store;
  let saved;
  let sync;

  beforeEach(function () {
    saved = [];
    store = {
      set: async function (values) {
        saved.push(Object.assign({}, values));
        Object.assign(store.account, values);
      },
      account: {
        folder_id: "",
        folder: "",
        cursor: "cursor-0",
        error_code: 0,
        error_source: "",
        error_since: 0,
        last_sync: 0,
        transfer_pending: false,
      },
    };

    modulePaths.forEach((p) => (originals[p] = require.cache[p]));

    // Dropbox keeps returning the change until the cursor moves past it
    const client = {
      filesListFolderContinue: function ({ cursor }) {
        const entries =
          cursor === "cursor-0"
            ? [
                {
                  ".tag": "file",
                  path_display: path,
                  name: "hello.txt",
                  size: contents.length,
                },
              ]
            : [];
        return Promise.resolve({
          result: {
            entries,
            cursor: cursor === "cursor-0" ? "cursor-1" : cursor,
            has_more: false,
          },
        });
      },
      filesListFolder: function () {
        return Promise.reject(
          new Error("the sync should continue from its cursor")
        );
      },
      filesGetMetadata: function () {
        return Promise.resolve({
          result: { path_display: path, size: contents.length },
        });
      },
      filesDownload: function () {
        return Promise.resolve({
          result: { fileBinary: Buffer.from(contents) },
        });
      },
    };

    require.cache[createClientPath] = {
      exports: async function () {
        return {
          error: null,
          client,
          account: Object.assign({}, store.account),
        };
      },
    };
    require.cache[databasePath] = {
      exports: {
        set: async function (_blogID, values) {
          return store.set(values);
        },
        setError: async function () {},
      },
    };
    delete require.cache[persistErrorPath];
    delete require.cache[syncPath];
    sync = require("../sync");
  });

  afterEach(async function () {
    await buildQueue.clear(this.blog.id);
    await buildQueue.alarm.cancel(this.blog.id);
    modulePaths.forEach((p) => {
      if (originals[p]) require.cache[p] = originals[p];
      else delete require.cache[p];
    });
  });

  function freeze() {
    return new SimpleError("NOREPLICAS Not enough good replicas to write.");
  }

  it("leaves the cursor in place when the build queue can't take the change, then applies it on the next sync", async function () {
    const blog = this.blog;

    spyOn(buildQueue, "add").and.callFake(async function () {
      throw freeze();
    });

    const err = await sync(blog).then(
      () => null,
      (err) => err
    );
    expect(isRedisUnavailableError(err)).toBe(true);

    // The file made it to the folder but not into the queue, and the cursor
    // was not moved past the change
    expect((await folder.read(blog.id, path)).toString("utf-8")).toEqual(
      contents
    );
    expect(store.account.cursor).toEqual("cursor-0");
    expect(saved.some((values) => "cursor" in values)).toBe(false);
    expect(await Entry.get(blog.id, path)).toBeFalsy();

    // The freeze is over
    buildQueue.add.and.callThrough();

    await sync(blog);

    expect(store.account.cursor).toEqual("cursor-1");
    const entry = await Entry.get(blog.id, path);
    expect(entry && !entry.deleted).toBe(true);
  });

  it("saves the cursor before the change is built", async function () {
    const blog = this.blog;
    let builtWhenSaved;

    const set = store.set;
    store.set = async function (values) {
      if ("cursor" in values)
        builtWhenSaved = !!(await Entry.get(blog.id, path));
      return set(values);
    };

    await sync(blog);

    expect(store.account.cursor).toEqual("cursor-1");
    expect(builtWhenSaved).toBe(false);

    // Built by the slice at the end of the sync
    const entry = await Entry.get(blog.id, path);
    expect(entry && !entry.deleted).toBe(true);
    expect(await buildQueue.size(blog.id)).toBe(0);
  });

  it("keeps the change queued when Redis refuses the build, and builds it once Redis is back", async function () {
    const blog = this.blog;

    spyOn(Entry, "set").and.callFake(async function () {
      throw freeze();
    });

    // The change is on disk and in the queue, so the cursor moves on
    await sync(blog);

    expect(store.account.cursor).toEqual("cursor-1");
    expect(await Entry.get(blog.id, path)).toBeFalsy();
    expect(await buildQueue.size(blog.id)).toBe(1);

    // The freeze is over: the build queue's alarm builds it
    Entry.set.and.callThrough();
    await buildQueue.run(blog.id);

    const entry = await Entry.get(blog.id, path);
    expect(entry && !entry.deleted).toBe(true);
    expect(await buildQueue.size(blog.id)).toBe(0);
  });

  it("stamps last_sync by default, but not for a catch-up sync", function (done) {
    const blog = this.blog;

    sync(blog)
      .then(
        () => null,
        (err) => err
      )
      .then(function (err) {
        if (err) return done.fail(err);

        expect(store.account.last_sync).toBeGreaterThan(0);
        expect(saved.some((values) => "last_sync" in values)).toBe(true);

        store.account.last_sync = 12345;
        store.account.cursor = "cursor-0";
        saved.length = 0;

        sync(blog, { stampLastSync: false })
          .then(
            () => null,
            (err) => err
          )
          .then(function (err) {
            if (err) return done.fail(err);

            expect(store.account.cursor).toEqual("cursor-1");
            expect(store.account.last_sync).toEqual(12345);
            expect(saved.some((values) => "last_sync" in values)).toBe(false);
            done();
          });
      });
  });

  it("still saves the cursor when update fails for another reason", function (done) {
    const blog = this.blog;

    spyOn(console, "error");
    spyOn(Entry, "set").and.callFake(async function () {
      throw new Error("this file is broken");
    });

    sync(blog)
      .then(
        () => null,
        (err) => err
      )
      .then(function (err) {
        if (err) return done.fail(err);

        expect(store.account.cursor).toEqual("cursor-1");
        done();
      });
  });
});
