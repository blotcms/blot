describe("iCloud macserver routes when Redis is unavailable", function () {
  // The macserver treats any reply that is not 2xx as a failed push, retries
  // it a few times, and then asks for a resync. So what matters is that a
  // route which could not update the database answers with an error AND
  // leaves the blog folder looking unchanged, otherwise the retry finds the
  // change already on disk and does nothing.
  const folder = require("../../../storage/folder");
  const Entry = require("../../../models/entry");
  const Blog = require("../../../models/blog");
  const database = require("../database");
  const { SimpleError } = require("redis");
  const buildQueue = require("../../../sync/buildQueue");
  const upload = require("../routes/site/upload");
  const remove = require("../routes/site/delete");
  const mkdir = require("../routes/site/mkdir");

  global.test.timeout(30 * 1000);
  global.test.blog();

  function freeze() {
    return new SimpleError("NOREPLICAS Not enough good replicas to write.");
  }

  function request(blogID, path, body) {
    const headers = {
      blogID,
      pathBase64: Buffer.from(path).toString("base64"),
      modifiedTime: new Date().toISOString(),
    };
    return { header: (name) => headers[name], body };
  }

  function response() {
    const res = {
      headersSent: false,
      headers: {},
      code: null,
      set(name, value) {
        res.headers[name] = value;
        return res;
      },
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

  async function call(route, blogID, path, body) {
    const res = response();
    await route(request(blogID, path, body), res);
    return res;
  }

  const getEntry = (blogID, path) => Entry.get(blogID, path);

  // The routes check, under the folder lock, that the blog is still on
  // iCloud (routes/site/stillConnected.js)
  beforeEach(async function () {
    await Blog.set(this.blog.id, { client: "icloud" });
    await database.store(this.blog.id, {
      sharingLink: "https://www.icloud.com/iclouddrive/test#Blog",
    });
  });

  afterEach(async function () {
    await database.delete(this.blog.id);
  });

  beforeEach(function () {
    spyOn(console, "warn");
    this.inFolder = (path) => folder.exists(this.blog.id, path);
  });

  describe("upload", function () {
    it("refuses, leaves no file behind, and builds the entry on the retry", async function () {
      const path = "/hello.txt";
      const blogID = this.blog.id;

      spyOn(buildQueue, "add").and.callFake(async () => {
        throw freeze();
      });

      // eslint-disable-next-line no-unused-vars
      for (const attempt of [1, 2]) {
        const res = await call(upload, blogID, path, Buffer.from("Hello"));
        expect(res.code).toBe(503);
        expect(res.headers["Retry-After"]).toBeTruthy();
        expect(await this.inFolder(path)).toBe(false);
      }

      buildQueue.add.and.callThrough();

      const res = await call(upload, blogID, path, Buffer.from("Hello"));
      expect(res.code).toBe(200);
      await buildQueue.run(blogID);
      expect((await getEntry(blogID, path)).html).toContain("Hello");
    });

    it("notices an edit that leaves the file the same size", async function () {
      const path = "/edit.txt";
      const blogID = this.blog.id;

      expect((await call(upload, blogID, path, Buffer.from("aaaa"))).code).toBe(
        200
      );
      await buildQueue.run(blogID);

      spyOn(buildQueue, "add").and.callFake(async () => {
        throw freeze();
      });

      expect((await call(upload, blogID, path, Buffer.from("aaab"))).code).toBe(
        503
      );

      // Same size as the version in the database, but no longer on disk, so
      // neither the retry nor a resync mistakes it for up to date
      expect(await this.inFolder(path)).toBe(false);

      buildQueue.add.and.callThrough();

      expect((await call(upload, blogID, path, Buffer.from("aaab"))).code).toBe(
        200
      );
      await buildQueue.run(blogID);
      expect((await getEntry(blogID, path)).html).toContain("aaab");
    });
  });

  describe("delete", function () {
    it("refuses, and the entry waits for a resync because the file is already gone", async function () {
      const path = "/gone.txt";
      const blogID = this.blog.id;

      expect((await call(upload, blogID, path, Buffer.from("Bye"))).code).toBe(
        200
      );
      await buildQueue.run(blogID);

      spyOn(buildQueue, "add").and.callFake(async () => {
        throw freeze();
      });

      const res = await call(remove, blogID, path);
      expect(res.code).toBe(503);
      expect(await this.inFolder(path)).toBe(false);
      expect((await getEntry(blogID, path)).deleted).toBeFalsy();

      buildQueue.add.and.callThrough();

      // Nothing left to delete, so the retry does not touch the entry
      expect((await call(remove, blogID, path)).code).toBe(204);
      expect((await getEntry(blogID, path)).deleted).toBeFalsy();
    });
  });

  describe("mkdir", function () {
    it("refuses and removes the directory, then creates it on the retry", async function () {
      const path = "/album+";
      const blogID = this.blog.id;

      spyOn(buildQueue, "add").and.callFake(async () => {
        throw freeze();
      });

      const res = await call(mkdir, blogID, path);
      expect(res.code).toBe(503);
      expect(await this.inFolder(path)).toBe(false);

      buildQueue.add.and.callThrough();

      expect((await call(mkdir, blogID, path)).code).toBe(200);
      expect(await this.inFolder(path)).toBe(true);
    });
  });
});
