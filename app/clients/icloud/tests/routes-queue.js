describe("iCloud macserver routes and the build queue", function () {
  // An upload answers once the file is saved and queued, and the build
  // happens afterwards (sync/buildQueue.js), so the macserver's next request
  // does not wait on it, or find the lock still held by a build.
  const Entry = require("../../../models/entry");
  const Blog = require("../../../models/blog");
  const hold = require("../../../sync/hold");
  const buildQueue = require("../../../sync/buildQueue");
  const database = require("../database");
  const upload = require("../routes/site/upload");

  global.test.timeout(30 * 1000);
  global.test.blog();

  function response() {
    const res = {
      headersSent: false,
      code: null,
      set: () => res,
      status(code) {
        res.code = code;
        return res;
      },
      send() {
        res.headersSent = true;
        return res;
      },
      sendStatus(code) {
        res.code = code;
        res.headersSent = true;
        return res;
      },
    };
    return res;
  }

  async function call(blogID, path, body) {
    const headers = {
      blogID,
      pathBase64: Buffer.from(path).toString("base64"),
      modifiedTime: new Date().toISOString(),
    };
    const res = response();
    await upload({ header: (name) => headers[name], body }, res);
    return res;
  }

  beforeEach(async function () {
    spyOn(console, "warn");
    await Blog.set(this.blog.id, { client: "icloud" });
    await database.store(this.blog.id, {
      sharingLink: "https://www.icloud.com/iclouddrive/test#Blog",
    });
  });

  afterEach(async function () {
    await database.delete(this.blog.id);
  });

  it("answers with the path queued, and builds it afterwards", async function () {
    const blogID = this.blog.id;
    const path = "/queued.txt";

    expect((await call(blogID, path, Buffer.from("Queued"))).code).toBe(200);
    expect((await buildQueue.has(blogID, [path])).size).toBe(1);

    await buildQueue.run(blogID);

    expect((await buildQueue.has(blogID, [path])).size).toBe(0);
    expect((await Entry.get(blogID, path)).html).toContain("Queued");
  });

  it("waits for a lock which is held briefly instead of answering 423", async function () {
    const blogID = this.blog.id;
    const path = "/waited.txt";
    let release;
    const released = new Promise((resolve) => (release = resolve));
    let holding;
    const held = new Promise((resolve) => (holding = resolve));

    const holder = hold(blogID, async () => {
      holding();
      await released;
    });

    await held;
    setTimeout(release, 4000);

    // The lock is held for 4 s, so the first retries find it still held
    // and the upload keeps trying
    const res = await call(blogID, path, Buffer.from("Waited"));
    await holder;

    expect(res.code).toBe(200);
    expect((await buildQueue.has(blogID, [path])).size).toBe(1);
  });
});
