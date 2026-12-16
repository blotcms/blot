describe("Blog.set", function () {
  const set = require("../set");
  const get = require("../get");
  const key = require("../key");
  const client = require("../../client");
  const config = require("../../../config");

  global.test.blog();

  it("resolves to the changed fields without a callback", async function () {
    const title = "Promise title " + Date.now();

    expect(await set(this.blog.id, { title })).toEqual(["title"]);
    expect(await set(this.blog.id, { title })).toEqual([]);
    expect((await get({ id: this.blog.id })).title).toBe(title);
  });

  it("rejects with the validation errors without a callback", async function () {
    const errors = await set(this.blog.id, { handle: "a" }).catch((e) => e);

    expect(errors.handle).toBeTruthy();
  });

  it("changes nothing for a blog which is not in the blogs set", async function () {
    const cacheID = await client.hGet(key.info(this.blog.id), "cacheID");

    await client.sRem(key.ids, this.blog.id);

    try {
      expect(await set(this.blog.id, { cacheID: Date.now() })).toEqual([]);
      expect(await client.hGet(key.info(this.blog.id), "cacheID")).toEqual(
        cacheID
      );
    } finally {
      await client.sAdd(key.ids, this.blog.id);
    }
  });

  it("will set the domain", async function () {
    const domain = "example.com";

    await set(this.blog.id, { domain: domain });
  });

  it("disables image metadata when turned off", async function () {
    await set(this.blog.id, { imageExif: "off" });

    const blog = await get({ id: this.blog.id });

    expect(blog.imageExif).toBe("off");
    expect(blog.isImageExifOff).toBe(true);
    expect(blog.isImageExifBasic).toBe(false);
  });

  it("saves full image metadata preference", async function () {
    await set(this.blog.id, { imageExif: "full" });

    const blog = await get({ id: this.blog.id });

    expect(blog.imageExif).toBe("full");
    expect(blog.isImageExifFull).toBe(true);
    expect(blog.isImageExifOff).toBe(false);
  });

  it("normalizes converter preferences", async function () {
    await set(this.blog.id, {
      converters: { img: false, markdown: "true", unknown: false },
    });

    const blog = await get({ id: this.blog.id });

    expect(blog.converters.img).toBe(false);
    expect(blog.converters.markdown).toBe(true);
    expect(blog.converters.docx).toBe(true);
    expect(blog.converters.unknown).toBe(undefined);
  });

  it("updates the handle host without touching custom domains", async function () {
    const originalHandle = this.blog.handle;
    const newHandle = originalHandle + "new";
    const oldHostKey = key.domain(originalHandle + "." + config.host);
    const newHostKey = key.domain(newHandle + "." + config.host);
    const preservedKey = key.domain("keep." + config.host);
    const customDomain = "custom-domain.test";
    const customDomainKey = key.domain(customDomain);

    await client.set(preservedKey, "keep");

    await set(this.blog.id, { domain: customDomain });

    const valuesBefore = await client.mGet([oldHostKey, customDomainKey]);
    expect(valuesBefore[0]).toBe(this.blog.id);
    expect(valuesBefore[1]).toBe(this.blog.id);

    await set(this.blog.id, { handle: newHandle });

    const values = await client.mGet([
      oldHostKey,
      preservedKey,
      newHostKey,
      customDomainKey,
    ]);
    expect(values[0]).toBe(null);
    expect(values[1]).toBe("keep");
    expect(values[2]).toBe(this.blog.id);
    expect(values[3]).toBe(this.blog.id);
  });

  it("updates the cacheID when the menu changes", async function () {
    const before = await get({ id: this.blog.id });

    const updatedMenu = before.menu.map(function (item, index) {
      if (index === 0) {
        return Object.assign({}, item, {
          label: item.label + " Updated",
        });
      }

      return item;
    });

    const originalCacheID = before.cacheID;

    await set(this.blog.id, { menu: updatedMenu });

    const after = await get({ id: this.blog.id });

    expect(after.menu[0].label).toBe(updatedMenu[0].label);
    expect(after.cacheID).toBeGreaterThan(originalCacheID);
  });

  it("increments cacheID monotonically when Date.now() would not advance", async function () {
    const frozenNow = 1000000000000;

    const before = await get({ id: this.blog.id });

    const originalCacheID = Number(before.cacheID) || 0;
    const dateNow = Date.now;

    const menuWithChange = before.menu.map(function (item, index) {
      return index === 0
        ? Object.assign({}, item, { label: item.label + " X" })
        : item;
    });

    Date.now = function () {
      return frozenNow;
    };

    try {
      await set(this.blog.id, { menu: menuWithChange });
    } finally {
      Date.now = dateNow;
    }

    const after = await get({ id: this.blog.id });

    expect(after.cacheID).toBeGreaterThan(originalCacheID);
    expect(after.cacheID).toBeGreaterThanOrEqual(frozenNow);
  });

  it("changes the cacheID when asked to set the value it already has", async function () {
    const before = await get({ id: this.blog.id });

    await set(this.blog.id, { cacheID: before.cacheID });

    const after = await get({ id: this.blog.id });

    expect(after.cacheID).toBeGreaterThan(before.cacheID);
  });
});
