describe("Blog.setStatus", function () {
  const get = require("../get");
  const setStatus = require("../setStatus");
  const { randomUUID: uuid } = require("crypto");

  // Create a test user before each spec
  global.test.blog();

  it("sets a status", async function () {
    const status = {
      message: "Hey",
      datestamp: Date.now(),
      syncID: "sync_" + uuid().slice(0, 7),
    };
    await setStatus(this.blog.id, status);
    const blog = await get({ id: this.blog.id });
    expect(blog.status).toEqual(status);
  });

  it("writes nothing for a blog which has been removed", async function () {
    const client = require("../../client");
    const key = require("../key");

    await setStatus(this.blog.id, { message: "Before" });
    const before = await client.hGet(key.info(this.blog.id), "status");
    const length = await client.lLen(key.status(this.blog.id));

    await client.sRem(key.ids, this.blog.id);

    try {
      await setStatus(this.blog.id, { message: "Late" });

      expect(await client.hGet(key.info(this.blog.id), "status")).toEqual(
        before
      );
      expect(await client.lLen(key.status(this.blog.id))).toEqual(length);
    } finally {
      await client.sAdd(key.ids, this.blog.id);
    }
  });

  it("fills in default values for a status", async function () {
    await setStatus(this.blog.id, {
      message: "Hey",
    });
    const { status } = await get({ id: this.blog.id });
    expect(status.syncID).toEqual("");
    expect(status.datestamp).toEqual(jasmine.any(Number));
  });

  it("overwrites an existing status", async function () {
    await setStatus(this.blog.id, {
      message: "First",
      syncID: "sync_" + uuid().slice(0, 7),
    });
    let blog = await get({ id: this.blog.id });
    const firstStatus = blog.status;
    expect(firstStatus.message).toEqual("First");
    await setStatus(this.blog.id, {
      message: "Second",
      syncID: "sync_" + uuid().slice(0, 7),
    });
    blog = await get({ id: this.blog.id });
    const secondStatus = blog.status;
    expect(secondStatus.message).toEqual("Second");
  });

  it("throws errors when the blogID is not passed", async function () {
    const status = {
      syncID: "sync_" + uuid().slice(0, 7),
      message: "Hey",
      datestamp: Date.now(),
    };

    // Missing blog id
    await expectAsync(setStatus()).toBeRejected();
    await expectAsync(setStatus(status)).toBeRejected();
    await expectAsync(setStatus(null, status)).toBeRejected();
    await expectAsync(setStatus(undefined, status)).toBeRejected();

    // Invalid blog id
    await expectAsync(setStatus(1, status)).toBeRejected();
    await expectAsync(setStatus(() => {}, status)).toBeRejected();
    await expectAsync(setStatus({}, status)).toBeRejected();

    // Sanity check
    await expectAsync(setStatus(this.blog.id, status)).not.toBeRejected();
  });

  it("throws errors when the status format is unexpected", async function () {
    await expectAsync(setStatus(this.blog.id, { error: 1 })).toBeRejected();

    await expectAsync(
      setStatus(this.blog.id, { message: null, error: true })
    ).toBeRejected();

    await expectAsync(setStatus(this.blog.id, {})).toBeRejected();
    await expectAsync(
      setStatus(this.blog.id, {
        error: false,
        syncing: true,
        message: null,
      })
    ).toBeRejected();
  });
});
