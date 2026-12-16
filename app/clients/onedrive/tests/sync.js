// A OneDrive sync against a mocked Graph and an in-memory copy of Blot's
// folder: what reaches storage/folder and the build queue, and when the delta
// link is saved
describe("onedrive sync", function () {
  const { Readable } = require("stream");
  const fs = require("fs-extra");
  const storage = require("../../../storage/folder");
  const { ofBuffer } = require("../util/quickXorHash");

  const syncPath = require.resolve("../sync");
  const lockPath = require.resolve("../../../sync");
  const databasePath = require.resolve("../database");
  const itemsPath = require.resolve("../items");
  const graphPath = require.resolve("../util/graph");
  const retryPath = require.resolve("../sync/retry");
  const paths = [
    syncPath,
    lockPath,
    databasePath,
    itemsPath,
    graphPath,
    retryPath,
  ];
  const originals = {};

  const BLOG = "blog_onedrivesync";
  const ROOT = "root";

  let files, calls, queued, saved, controller, downloads, deltaPages, account;
  let pending, retryUpdates, giveUp, requests;

  // Blot's folder: path -> Buffer, or null for a folder
  function seed() {
    files = new Map([
      ["/Posts", null],
      ["/Posts/one.txt", Buffer.from("one")],
      ["/two.txt", Buffer.from("old")],
      ["/three.txt", Buffer.from("three")],
    ]);
  }

  const storedItems = () =>
    new Map([
      ["posts", { n: "Posts", p: ROOT, d: 1 }],
      [
        "one",
        { n: "one.txt", p: "posts", h: ofBuffer(Buffer.from("one")), s: 3 },
      ],
      ["two", { n: "two.txt", p: ROOT, h: ofBuffer(Buffer.from("old")), s: 3 }],
      [
        "three",
        { n: "three.txt", p: ROOT, h: ofBuffer(Buffer.from("three")), s: 5 },
      ],
    ]);

  const within = (path, dir) => path === dir || path.startsWith(dir + "/");

  function fakeStorage() {
    spyOn(storage, "stat").and.callFake(async (blogID, path) => {
      if (!files.has(path)) {
        const err = new Error("ENOENT");
        err.code = "ENOENT";
        throw err;
      }
      const bytes = files.get(path);
      return bytes === null
        ? { isDirectory: true, size: 0 }
        : { isDirectory: false, size: bytes.length, sha1: null };
    });
    spyOn(storage, "exists").and.callFake(async (blogID, path) =>
      files.has(path)
    );
    spyOn(storage, "isPlaceholder").and.callFake(async () => false);
    // Jasmine 3.3's callFake refuses an async generator itself
    async function* walk(dir) {
      for (const path of [...files.keys()].sort()) {
        if (path !== dir && within(path, dir)) yield path;
      }
    }
    spyOn(storage, "walk").and.callFake((blogID, dir) => walk(dir));
    spyOn(storage, "remove").and.callFake(async (blogID, path) => {
      calls.push(["remove", path]);
      for (const each of [...files.keys()])
        if (within(each, path)) files.delete(each);
    });
    spyOn(storage, "move").and.callFake(async (blogID, from, to) => {
      calls.push(["move", from, to]);
      for (const each of [...files.keys()]) {
        if (!within(each, from)) continue;
        files.set(to + each.slice(from.length), files.get(each));
        files.delete(each);
      }
    });
    spyOn(storage, "mkdir").and.callFake(async (blogID, path) => {
      calls.push(["mkdir", path]);
      files.set(path, null);
    });
    spyOn(storage, "writeFrom").and.callFake(async (blogID, path, source) => {
      const bytes = await fs.readFile(source);
      calls.push(["write", path, bytes.toString()]);
      files.set(path, bytes);
    });
    spyOn(storage, "writePlaceholder").and.callFake(async (blogID, path) => {
      calls.push(["placeholder", path]);
      files.set(path, Buffer.alloc(0));
    });
    spyOn(storage, "listAll").and.callFake(async (blogID, dir) =>
      [...files.keys()]
        .filter(
          (path) =>
            path !== dir && path.slice(0, path.lastIndexOf("/") || 1) === dir
        )
        .map((path) => ({
          name: path.slice(path.lastIndexOf("/") + 1),
          isDirectory: files.get(path) === null,
          size: files.get(path) ? files.get(path).length : 0,
        }))
    );
    // Hashing a local file reads it
    spyOn(storage, "withLocal").and.callFake(async (blogID, path, fn) => {
      const tmp = require("path").join(
        require("../../../helper/tempDir")(),
        "onedrive-spec-" + Date.now()
      );
      await fs.outputFile(tmp, files.get(path));
      try {
        return await fn(tmp, { size: files.get(path).length });
      } finally {
        await fs.remove(tmp);
      }
    });
  }

  beforeEach(function () {
    paths.forEach((path) => (originals[path] = require.cache[path]));
    seed();
    calls = [];
    queued = [];
    saved = { items: [], database: [] };
    downloads = {};
    controller = new AbortController();
    account = { folder_id: ROOT, delta_link: "link1", error_code: 0 };
    deltaPages = {
      link1: {
        value: [
          // Posts renamed, two.txt edited, three.txt deleted
          {
            id: "posts",
            name: "Essays",
            parentReference: { id: ROOT },
            folder: {},
            lastModifiedDateTime: "2026-12-15T10:00:00Z",
          },
          {
            id: "two",
            name: "two.txt",
            parentReference: { id: ROOT },
            file: { hashes: { quickXorHash: ofBuffer(Buffer.from("new!")) } },
            size: 4,
            lastModifiedDateTime: "2026-12-15T10:01:00Z",
          },
          { id: "three", parentReference: { id: ROOT }, deleted: {} },
        ],
        "@odata.deltaLink": "link2",
      },
    };
    downloads.two = () => Buffer.from("new!");

    fakeStorage();

    require.cache[lockPath] = {
      exports: async (blogID, fn) =>
        fn({
          signal: controller.signal,
          log: () => {},
          status: () => {},
          update: async () => {},
          queue: async (path) => {
            controller.signal.throwIfAborted();
            queued.push(path);
          },
          expect: async () => {},
        }),
    };
    require.cache[databasePath] = {
      exports: {
        get: async () => account,
        set: async (blogID, changes) => saved.database.push(changes),
        setError: async () => {},
      },
    };
    require.cache[itemsPath] = {
      exports: {
        load: async () => storedItems(),
        save: async (blogID, changed, removed) =>
          saved.items.push({ changed: [...changed.keys()], removed }),
        replace: async (blogID, map) =>
          saved.items.push({ replaced: [...map.keys()] }),
      },
    };
    pending = new Map();
    retryUpdates = [];
    giveUp = [];
    requests = [];
    require.cache[retryPath] = {
      exports: {
        load: async () => new Map(pending),
        update: async (blogID, update) => {
          retryUpdates.push(update);
          return giveUp;
        },
      },
    };
    require.cache[graphPath] = {
      exports: async () => ({
        account,
        request: async (method, url) => {
          requests.push(url);
          if (!deltaPages[url]) throw new Error("Unexpected request " + url);
          return deltaPages[url];
        },
        download: async (id) => Readable.from([downloads[id]()]),
      }),
    };

    delete require.cache[syncPath];
    const sync = require("../sync");
    spyOn(sync.hashes, "load").and.callFake(async () => ({
      get: () => undefined,
      set: () => {},
      save: async () => {},
    }));
  });

  afterEach(function () {
    paths.forEach((path) => {
      if (originals[path]) require.cache[path] = originals[path];
      else delete require.cache[path];
    });
  });

  it("applies a rename, an edit and a delete, then saves the delta link", async function () {
    const sync = require("../sync");
    const summary = await sync(BLOG);

    expect(calls).toEqual([
      ["remove", "/three.txt"],
      ["move", "/Posts", "/Essays"],
      ["write", "/two.txt", "new!"],
    ]);
    expect(queued).toEqual([
      "/three.txt",
      "/Posts",
      "/Posts/one.txt",
      "/Essays",
      "/Essays/one.txt",
      "/two.txt",
    ]);
    expect(summary).toEqual(
      jasmine.objectContaining({
        downloaded: 1,
        removed: 1,
        moved: 1,
        failed: 0,
      })
    );
    expect(saved.items).toEqual([
      { changed: ["posts", "two"], removed: ["three"] },
    ]);
    expect(saved.database.length).toBe(1);
    expect(saved.database[0].delta_link).toBe("link2");
    expect(saved.database[0].error_code).toBe(0);
  });

  it("leaves the delta link and item map alone when the sync is stopped", async function () {
    require.cache[lockPath].exports = async (blogID, fn) =>
      fn({
        signal: controller.signal,
        log: () => {},
        status: () => {},
        queue: async () => {
          controller.abort();
          controller.signal.throwIfAborted();
        },
        expect: async () => {},
      });
    delete require.cache[syncPath];
    const sync = require("../sync");
    spyOn(sync.hashes, "load").and.callFake(async () => ({
      get: () => undefined,
      set: () => {},
      save: async () => {},
    }));

    await expectAsync(sync(BLOG)).toBeRejected();
    expect(saved.database).toEqual([]);
    expect(saved.items).toEqual([]);
  });

  it("doesn't write a download whose bytes don't match OneDrive's hash", async function () {
    downloads.two = () => Buffer.from("tampered");
    const sync = require("../sync");
    const summary = await sync(BLOG);

    expect(calls.filter((call) => call[0] === "write")).toEqual([]);
    expect(files.get("/two.txt").toString()).toBe("old");
    expect(queued).not.toContain("/two.txt");
    expect(summary.failed).toBe(1);
  });

  it("saves everything else after a failure, and keeps the failed item's old entry to retry", async function () {
    downloads.two = () => Buffer.from("tampered");
    const sync = require("../sync");
    await sync(BLOG);

    // The rename and the delete are not applied again by the next sync
    expect(saved.items).toEqual([{ changed: ["posts"], removed: ["three"] }]);
    expect(saved.database[0].delta_link).toBe("link2");
    expect(retryUpdates).toEqual([{ failed: ["two"], succeeded: [] }]);
  });

  it("fetches a failed item by ID on the next sync and retries it", async function () {
    pending.set("two", 1);
    deltaPages.link1 = { value: [], "@odata.deltaLink": "link2" };
    deltaPages["/me/drive/items/two"] = {
      id: "two",
      name: "two.txt",
      parentReference: { id: ROOT },
      file: { hashes: { quickXorHash: ofBuffer(Buffer.from("new!")) } },
      size: 4,
    };
    const sync = require("../sync");
    await sync(BLOG);

    expect(calls).toEqual([["write", "/two.txt", "new!"]]);
    expect(queued).toEqual(["/two.txt"]);
    expect(saved.items).toEqual([{ changed: ["two"], removed: [] }]);
    expect(retryUpdates).toEqual([{ failed: [], succeeded: ["two"] }]);
  });

  it("saves an item given up on as OneDrive has it, for the daily resync", async function () {
    downloads.two = () => Buffer.from("tampered");
    giveUp = ["two"];
    const sync = require("../sync");
    await sync(BLOG);

    expect(saved.items).toEqual([
      { changed: ["posts", "two"], removed: ["three"] },
    ]);
  });

  it("lists a folder moved in from outside, which arrives without its files", async function () {
    deltaPages.link1 = {
      value: [
        {
          id: "moved",
          name: "Moved",
          parentReference: { id: ROOT },
          folder: { childCount: 1 },
        },
      ],
      "@odata.deltaLink": "link2",
    };
    deltaPages["/me/drive/items/moved/delta"] = {
      value: [
        {
          id: "moved",
          name: "Moved",
          parentReference: { id: ROOT },
          folder: { childCount: 1 },
        },
        {
          id: "inside",
          name: "inside.txt",
          parentReference: { id: "moved" },
          file: { hashes: { quickXorHash: ofBuffer(Buffer.from("in")) } },
          size: 2,
        },
      ],
      "@odata.deltaLink": "ignored",
    };
    downloads.inside = () => Buffer.from("in");
    const sync = require("../sync");
    await sync(BLOG);

    expect(calls).toEqual([
      ["mkdir", "/Moved"],
      ["write", "/Moved/inside.txt", "in"],
    ]);
    expect(saved.database[0].delta_link).toBe("link2");
  });

  it("starts again from a full listing when the delta link has expired", async function () {
    const base = "/me/drive/items/root/delta";
    const expired = new Error("Gone");
    expired.status = 410;
    deltaPages.link1 = null;
    const request = async (method, url) => {
      if (url === "link1") throw expired;
      if (url === base)
        return {
          value: [
            { id: ROOT, name: "Site", folder: {} },
            {
              id: "posts",
              name: "Posts",
              parentReference: { id: ROOT },
              folder: {},
            },
            {
              id: "one",
              name: "one.txt",
              parentReference: { id: "posts" },
              file: { hashes: { quickXorHash: ofBuffer(Buffer.from("one")) } },
              size: 3,
            },
          ],
          "@odata.deltaLink": "fresh",
        };
      throw new Error("Unexpected request " + url);
    };
    require.cache[graphPath].exports = async () => ({
      account,
      request,
      download: async () => {
        throw new Error("Nothing should be downloaded");
      },
    });
    const sync = require("../sync");
    await sync(BLOG);

    expect(calls).toEqual([
      ["remove", "/three.txt"],
      ["remove", "/two.txt"],
    ]);
    expect(saved.items).toEqual([{ replaced: ["posts", "one"] }]);
    expect(saved.database[0].delta_link).toBe("fresh");
    expect(saved.database[0].folder).toBe("Site");
  });

  describe("a full walk", function () {
    const listed = (...value) => ({
      value,
      "@odata.deltaLink": "fresh",
    });
    const rootItem = { id: ROOT, name: "Site", folder: {} };
    const oneItem = {
      id: "one",
      name: "one.txt",
      parentReference: { id: "posts" },
      file: { hashes: { quickXorHash: ofBuffer(Buffer.from("one")) } },
      size: 3,
    };
    const postsItem = {
      id: "posts",
      name: "Posts",
      parentReference: { id: ROOT },
      folder: {},
    };

    beforeEach(function () {
      account.delta_link = "";
    });

    it("keeps files whose names OneDrive refuses", async function () {
      files.set("/a:b.txt", Buffer.from("kept"));
      files.set("/Old", null);
      files.set("/Old/what?.txt", Buffer.from("kept"));
      files.set("/Old/plain.txt", Buffer.from("gone"));
      deltaPages["/me/drive/items/root/delta"] = listed(
        rootItem,
        postsItem,
        oneItem
      );
      const sync = require("../sync");
      await sync(BLOG);

      expect(calls).toEqual([
        ["remove", "/Old/plain.txt"],
        ["remove", "/three.txt"],
        ["remove", "/two.txt"],
      ]);
      expect(files.has("/a:b.txt")).toBe(true);
      expect(files.has("/Old/what?.txt")).toBe(true);
    });

    it("removes nothing when the listing lacks the site's folder", async function () {
      deltaPages["/me/drive/items/root/delta"] = listed(postsItem, oneItem);
      const sync = require("../sync");
      const summary = await sync(BLOG);

      expect(calls).toEqual([]);
      expect(summary.failed).toBe(1);
      expect(saved.database).toEqual([]);
      expect(saved.items).toEqual([]);
    });

    it("removes nothing when the listing has no files but Blot's folder does", async function () {
      deltaPages["/me/drive/items/root/delta"] = listed(rootItem, postsItem);
      const sync = require("../sync");
      const summary = await sync(BLOG);

      expect(calls).toEqual([]);
      expect(summary.failed).toBe(1);
      expect(saved.database).toEqual([]);
    });

    it("matches children whose parent ID differs in case from the folder's", async function () {
      deltaPages["/me/drive/items/root/delta"] = listed(
        rootItem,
        { ...postsItem, parentReference: { id: "ROOT" } },
        { ...oneItem, parentReference: { id: "POSTS" } }
      );
      const sync = require("../sync");
      await sync(BLOG);

      expect(calls).toEqual([
        ["remove", "/three.txt"],
        ["remove", "/two.txt"],
      ]);
    });
  });

  it("skips a site whose transfer to OneDrive hasn't finished", async function () {
    account.transfer_pending = true;
    const sync = require("../sync");
    await sync(BLOG);
    expect(calls).toEqual([]);
    expect(saved.database).toEqual([]);
  });
});
