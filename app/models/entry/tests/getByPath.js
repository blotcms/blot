describe("entry.getByPath", function () {
  require("./setup")();

  const getByPath = require("../getByPath");

  const lookup = function (blogID, path) {
    return getByPath(blogID, path);
  };

  it("treats a failed read as finding nothing, and never rejects", async function () {
    await this.set("/Pages/Home.txt", "Hello from home");

    spyOn(console, "error");
    const redis = require("models/client");
    const mGet = spyOn(redis, "mGet").and.callFake(() =>
      Promise.reject(new Error("boom"))
    );
    const zRange = spyOn(redis, "zRange").and.callFake(() =>
      Promise.reject(new Error("boom"))
    );

    const entry = await lookup(this.blog.id, "/pages/home.txt");

    // the blog cleanup needs the real commands
    mGet.and.callThrough();
    zRange.and.callThrough();

    expect(entry).toBeUndefined();
  });

  it("returns the entry when the path matches exactly", async function () {
    await this.set("/Pages/Home.txt", "Hello from home");

    const entry = await lookup(this.blog.id, "/Pages/Home.txt");

    expect(entry).toBeTruthy();
    expect(entry.path).toEqual("/Pages/Home.txt");
  });

  it("resolves a differently-cased path to its canonical entry", async function () {
    await this.set("/Pages/Home.txt", "Hello from home");

    const entry = await lookup(this.blog.id, "/pages/home.txt");

    expect(entry).toBeTruthy();
    expect(entry.path).toEqual("/Pages/Home.txt");
  });

  it("returns nothing when no entry matches case-insensitively", async function () {
    await this.set("/Pages/Home.txt", "Hello from home");

    const entry = await lookup(this.blog.id, "/pages/missing.txt");

    expect(entry).toBeUndefined();
  });

  it("prefers a live entry over a same-path tombstone left by a case rename", async function () {
    await this.set("/pages/home.txt", "Old lower-case entry");
    await this.drop("/pages/home.txt");
    await this.set("/Pages/Home.txt", "New true-case entry");

    const entry = await lookup(this.blog.id, "/pages/home.txt");

    expect(entry).toBeTruthy();
    expect(entry.path).toEqual("/Pages/Home.txt");
    expect(entry.deleted).toEqual(false);
  });

  it("falls back to the exact-case entry when it is the only match", async function () {
    await this.set("/pages/home.txt", "Only entry");
    await this.drop("/pages/home.txt");

    const entry = await lookup(this.blog.id, "/pages/home.txt");

    expect(entry).toBeTruthy();
    expect(entry.path).toEqual("/pages/home.txt");
    expect(entry.deleted).toEqual(true);
  });
});
