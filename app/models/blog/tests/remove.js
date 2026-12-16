describe("Blog.remove", function () {
  const create = require("../create");
  const remove = require("../remove");
  const getAllIDs = require("../getAllIDs");
  const redisSearch = require("../../../helper/redisSearch");

  // Create a test user and blog before each spec
  global.test.user();

  beforeEach(async function () {
    this.blog = await create(this.user.uid, { handle: "exampleblog" });
    if (!this.blog) throw new Error("No blog");
  });

  it("removes a blog", async function () {
    await remove(this.blog.id);

    const results = await redisSearch(this.blog.id);

    expect(results).toEqual([]);
  });

  it("removes the keys of its former handles and other hosts, and no others", async function () {
    const client = require("../../client");
    const set = require("../set");

    await set(this.blog.id, { handle: "exampleblogrenamed" });
    await client.set("domain:www.example-alias.com", this.blog.id);
    await client.set("handle:someoneelse", "blog_someoneelse");

    try {
      expect(await client.get("handle:exampleblog")).toEqual(this.blog.id);

      await remove(this.blog.id);

      expect(await client.get("handle:exampleblog")).toBeNull();
      expect(await client.get("handle:exampleblogrenamed")).toBeNull();
      expect(await client.get("domain:www.example-alias.com")).toBeNull();
      expect(await client.get("handle:someoneelse")).toEqual(
        "blog_someoneelse"
      );
    } finally {
      await client.del("handle:someoneelse");
    }
  });

  it("removes the blog's folder and nothing beside it", async function () {
    const folder = require("../../../storage/folder");
    const otherID = this.blog.id + "0";

    await Promise.all([
      folder.write(this.blog.id, "/posts/a.txt", "Hello"),
      folder.write(otherID, "/b.txt", "Other"),
    ]);

    await remove(this.blog.id);

    const found = await Promise.all([
      folder.exists(this.blog.id, "/posts/a.txt"),
      folder.listNames(this.blog.id, "/").catch(function () {
        return [];
      }),
      folder.exists(otherID, "/b.txt"),
    ]);

    await folder.removeAll(otherID);

    expect(found[0]).toBe(false);
    expect(found[1]).toEqual([]);
    expect(found[2]).toBe(true);
  });

  it("removes a blog which has no folder", async function () {
    await require("../../../storage/folder").removeAll(this.blog.id);
    await remove(this.blog.id);
  });

  it("removes a blog with more keys than one batch deletes", async function () {
    const client = require("../../client");
    const count = remove.UNLINK_SIZE * 2 + 10;
    const multi = client.multi();
    const unlink = spyOn(client, "unlink").and.callThrough();

    for (let i = 0; i < count; i++)
      multi.set("blog:" + this.blog.id + ":extra:" + i, "x");
    await multi.exec();

    await remove(this.blog.id);

    expect(await redisSearch(this.blog.id)).toEqual([]);
    expect(await getAllIDs()).not.toContain(this.blog.id);
    expect(unlink.calls.count()).toBeGreaterThan(2);
    unlink.calls.allArgs().forEach(function ([keys]) {
      expect(keys.length).toBeLessThanOrEqual(remove.UNLINK_SIZE);
    });
  });

  it("removes a blog from list of all blogs", async function () {
    const blog = await remove(this.blog.id);

    expect(await getAllIDs()).not.toContain(blog.id);
  });

  it("leaves the folder lock to a sync which still holds it", async function () {
    const folderLock = require("../../../sync/lock");
    const blogID = this.blog.id;
    const lost = jasmine.createSpy("onCompromised");
    const held = await folderLock.lock(blogID, { onCompromised: lost });

    await remove(blogID);

    expect((await folderLock.inspect(blogID)).held).toBe(true);

    await held.release();

    expect(lost).not.toHaveBeenCalled();
    expect((await folderLock.inspect(blogID)).held).toBe(false);
  });

  it("leaves the keys a disconnect's seize left behind", async function () {
    const folderLock = require("../../../sync/lock");
    const client = require("../../client");
    const blogID = this.blog.id;

    await client.set(folderLock.seizedKey(blogID), "1", { PX: 30000 });

    await remove(blogID);

    // A holder the seize took the lock from still finds it seized
    expect(await folderLock.wasSeized(blogID)).toBe(true);
    await client.del(folderLock.seizedKey(blogID));
  });

  it("disconnects a disabled blog's client without enabling it", async function () {
    const Blog = require("../index");
    const clients = require("../../../clients");
    const set = require("../set");
    const seen = [];
    const disconnect = clients.git.disconnect;

    await set(this.blog.id, { client: "git", isDisabled: true });

    spyOn(clients.git, "disconnect").and.callFake(async function (blogID) {
      seen.push((await Blog.get({ id: blogID })).isDisabled);
      await disconnect(blogID);
      seen.push((await Blog.get({ id: blogID })).isDisabled);
    });

    await remove(this.blog.id);

    expect(clients.git.disconnect).toHaveBeenCalledWith(this.blog.id);
    expect(seen).toEqual([true, true]);
    expect(await getAllIDs()).not.toContain(this.blog.id);
  });

  describe("templates", function () {
    const client = require("../../client");
    const Template = require("../../template");
    const templateKey = require("../../template/key");

    async function createTemplate(blogID, name, hash) {
      const template = await Template.create(blogID, name, {});
      await client.hSet(
        templateKey.metadata(template.id),
        "cdn",
        JSON.stringify({ "style.css": hash })
      );
      await client.set(templateKey.renderedOutput(hash), "rendered");
      return template;
    }

    it("drops the blog's templates: their rendered outputs go and their purges are queued", async function () {
      const purge = spyOn(
        require("../../../cdn/purgeQueue"),
        "add"
      ).and.callThrough();
      const hash = "a1b2c3d4e5f6a7b8";

      await createTemplate(this.blog.id, "mine", hash);
      expect(await client.get(templateKey.renderedOutput(hash))).toEqual(
        "rendered"
      );

      await remove(this.blog.id);

      expect(await client.get(templateKey.renderedOutput(hash))).toBeNull();
      expect(
        purge.calls.allArgs().some(function (args) {
          return args[0].length > 0;
        })
      ).toBe(true);
    });

    it("still removes the blog when a template fails to drop", async function () {
      const logged = spyOn(console, "error");
      let calls = 0;

      await createTemplate(this.blog.id, "first", "c1d2e3f4a5b6c7d8");
      await createTemplate(this.blog.id, "second", "d1e2f3a4b5c6d7e8");

      const count = (
        await client.sMembers(templateKey.blogTemplates(this.blog.id))
      ).length;

      // Template.drop's last step; the first template's drop throws
      spyOn(
        require("../../template/util/cacheID"),
        "bumpBlogIfInstalled"
      ).and.callFake(async function () {
        calls++;
        if (calls === 1) throw new Error("drop failed");
      });

      await remove(this.blog.id);

      // The blog's own templates too, not only the two above
      expect(calls).toEqual(count);
      expect(count).toBeGreaterThan(1);
      expect(logged).toHaveBeenCalled();
      expect(await getAllIDs()).not.toContain(this.blog.id);
      expect(await redisSearch(this.blog.id)).toEqual([]);
    });
  });

  describe("when interrupted", function () {
    const client = require("../../client");
    const key = require("../key");
    const Blog = require("../index");
    const User = require("../../user");
    const discover = require("../../discover");

    // Fails the step after the user is updated, as a kill there would
    function interrupt() {
      return spyOn(discover, "removeBlog").and.callFake(() =>
        Promise.reject(new Error("killed"))
      );
    }

    // An interrupted removal keeps the handle claimed, so finish it or the
    // next spec can't create its blog
    afterEach(async function () {
      const purgeQueue = require("../../../cdn/purgeQueue");
      [discover.removeBlog, purgeQueue.blog].forEach(function (fn) {
        if (jasmine.isSpy(fn)) fn.and.callThrough();
      });
      await remove(this.blog.id).catch(function () {});
      await client.zRem(key.removing, this.blog.id);
      await client.hDel(key.removalAttempts, this.blog.id);
    });

    it("records the blog while it is being removed and drops it at the end", async function () {
      interrupt();

      await expectAsync(remove(this.blog.id)).toBeRejected();

      expect(await client.zScore(key.removing, this.blog.id)).toBeGreaterThan(
        Date.now()
      );

      discover.removeBlog.and.callThrough();
      await remove(this.blog.id);

      expect(await client.zScore(key.removing, this.blog.id)).toBeNull();
    });

    it("stops the site serving while the removal is unfinished", async function () {
      interrupt();

      await expectAsync(remove(this.blog.id)).toBeRejected();

      const blog = await Blog.get({ id: this.blog.id });

      expect(blog.isDisabled).toBe(true);
      expect((await User.getById(this.user.uid)).blogs).not.toContain(blog.id);
    });

    it("finishes a blog the owner no longer lists and discover has dropped", async function () {
      const folder = require("../../../storage/folder");

      await folder.write(this.blog.id, "/a.txt", "Hello");
      interrupt();
      await expectAsync(remove(this.blog.id)).toBeRejected();

      discover.removeBlog.and.callThrough();
      await remove(this.blog.id);
      await remove(this.blog.id).then(
        function () {
          throw new Error("Expected the finished blog to be gone");
        },
        function (err) {
          expect(err.message).toEqual("No blog");
        }
      );

      expect(await folder.exists(this.blog.id, "/a.txt")).toBe(false);
      expect(await redisSearch(this.blog.id)).toEqual([]);
    });

    it("finishes a removal whose blog record is already deleted", async function () {
      const purgeQueue = require("../../../cdn/purgeQueue");
      const purge = spyOn(purgeQueue, "blog").and.callFake(() =>
        Promise.reject(new Error("killed"))
      );

      await expectAsync(remove(this.blog.id)).toBeRejected();

      expect(await Blog.get({ id: this.blog.id })).toBeUndefined();
      expect(await client.zScore(key.removing, this.blog.id)).not.toBeNull();

      purge.and.returnValue(Promise.resolve());
      await remove(this.blog.id);

      expect(purge).toHaveBeenCalledTimes(2);
      expect(await redisSearch(this.blog.id)).toEqual([]);
    });
  });

  it("returns a promise without a callback", async function () {
    const removed = await remove(this.blog.id);

    expect(removed.id).toEqual(this.blog.id);
    expect(await getAllIDs()).not.toContain(this.blog.id);
  });
});
