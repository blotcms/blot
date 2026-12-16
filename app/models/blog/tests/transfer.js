describe("Blog.transfer", function () {
  const Blog = require("..");
  const User = require("../../user");
  const client = require("../../client");
  const database = require("../../../clients/git/database");
  const removalBilling = require("../removalBilling");
  const resume = require("../../../scheduler/resume-blog-removal");

  global.test.user();

  beforeEach(async function () {
    this.blog = await Blog.create(this.user.uid, {
      handle: "transferblog" + Date.now(),
    });
    const hash = await User.hashPassword("recipient-password");
    this.recipient = await User.create(
      "transfer-recipient-" + Date.now() + "@example.com",
      hash,
      {},
      {}
    );
  });

  afterEach(async function () {
    await removalBilling.clear(this.blog.id);
    await Blog.remove(this.blog.id).catch(() => {});
    await User.remove(this.recipient.uid).catch(() => {});
  });

  it("gives the site to the new owner and takes it off the former owner's list", async function () {
    const result = await Blog.transfer(this.blog.id, this.recipient.uid);

    expect(result).toEqual({ from: this.user.uid, to: this.recipient.uid });
    expect((await Blog.get({ id: this.blog.id })).owner).toBe(
      this.recipient.uid
    );

    const former = await User.getById(this.user.uid);
    const recipient = await User.getById(this.recipient.uid);

    expect(former.blogs).not.toContain(this.blog.id);
    expect(former.lastSession).toBe("");
    expect(recipient.blogs).toEqual([this.blog.id]);
    expect(await removalBilling.pending()).toEqual([]);
  });

  it("changes nothing when run again", async function () {
    await Blog.transfer(this.blog.id, this.recipient.uid);
    const result = await Blog.transfer(this.blog.id, this.recipient.uid);

    expect(result).toEqual({
      from: this.recipient.uid,
      to: this.recipient.uid,
    });
    expect((await User.getById(this.recipient.uid)).blogs).toEqual([
      this.blog.id,
    ]);
  });

  it("finishes a transfer that was cut off after the owner changed", async function () {
    // The state a kill leaves after the owner changed
    await removalBilling.record(this.blog.id, this.user.uid);
    await client.hSet(Blog.key.info(this.blog.id), "owner", this.recipient.uid);

    const result = await Blog.transfer(this.blog.id, this.recipient.uid);

    expect(result).toEqual({ from: this.user.uid, to: this.recipient.uid });
    expect((await User.getById(this.recipient.uid)).blogs).toEqual([
      this.blog.id,
    ]);
    expect((await User.getById(this.user.uid)).blogs).not.toContain(
      this.blog.id
    );
    expect(await removalBilling.pending()).toEqual([]);
  });

  it("lets the scheduler finish a transfer that was cut off", async function () {
    spyOn(console, "log");
    await removalBilling.record(this.blog.id, this.user.uid, 0);
    await client.hSet(Blog.key.info(this.blog.id), "owner", this.recipient.uid);

    await resume();

    expect((await User.getById(this.user.uid)).blogs).not.toContain(
      this.blog.id
    );
    expect((await User.getById(this.recipient.uid)).blogs).toEqual([
      this.blog.id,
    ]);
    expect(await removalBilling.pending()).toEqual([]);
    expect(await Blog.get({ id: this.blog.id })).toBeDefined();
  });

  it("lets the scheduler drop the record of a transfer cut off before the owner changed", async function () {
    spyOn(console, "log");
    await removalBilling.record(this.blog.id, this.user.uid, 0);

    await resume();

    expect(await removalBilling.pending()).toEqual([]);
    expect((await Blog.get({ id: this.blog.id })).owner).toBe(this.user.uid);
  });

  it("moves Git access with a Git site", async function () {
    await Blog.set(this.blog.id, { client: "git" });
    await database.createToken(this.user.uid);

    await Blog.transfer(this.blog.id, this.recipient.uid);

    expect(await database.getToken(this.recipient.uid)).toEqual(
      jasmine.any(String)
    );
    expect(await database.getToken(this.user.uid)).toBeNull();

    await database.flush(this.recipient.uid);
  });

  it("keeps the former owner's Git token while they have another Git site", async function () {
    const other = await Blog.create(this.user.uid, {
      handle: "transferother" + Date.now(),
    });

    try {
      await Blog.set(this.blog.id, { client: "git" });
      await Blog.set(other.id, { client: "git" });
      await database.createToken(this.user.uid);
      const token = await database.getToken(this.user.uid);

      await Blog.transfer(this.blog.id, this.recipient.uid);

      expect(await database.getToken(this.user.uid)).toBe(token);
      expect(await database.getToken(this.recipient.uid)).not.toBe(token);
    } finally {
      await Blog.set(other.id, { client: "" });
      await Blog.remove(other.id);
      await database.flush(this.recipient.uid);
    }
  });

  it("refuses a user who doesn't exist", async function () {
    let error;

    try {
      await Blog.transfer(this.blog.id, "nobody");
    } catch (err) {
      error = err;
    }

    expect(error && error.message).toMatch(/No user/);
    expect((await Blog.get({ id: this.blog.id })).owner).toBe(this.user.uid);
  });
});
