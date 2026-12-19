describe("redirects (promise form)", function () {
  const Redirects = require("..");

  global.test.blog();

  it("sets, lists, checks and drops without a callback", async function () {
    const id = this.blog.id;

    await Redirects.set(id, [{ from: "/a", to: "/b" }]);

    expect(await Redirects.list(id)).toEqual([
      { from: "/a", to: "/b", index: 0 },
    ]);
    expect(await Redirects.check(id, "/a")).toEqual("/b");

    await Redirects.drop(id, "/a");

    expect(await Redirects.list(id)).toEqual([]);
    expect(await Redirects.check(id, "/a")).toBeFalsy();
  });

  it("gets a plain and a regex redirect with a promise", async function () {
    const id = this.blog.id;

    await Redirects.set(id, [
      { from: "/plain", to: "/dest" },
      { from: "\\/old\\/(.*)", to: "/new/$1" },
    ]);

    expect(await Redirects.get(id, "/plain")).toEqual("/dest");
    expect(await Redirects.get(id, "/missing")).toBeNull();
    expect(await Redirects.get(id, "\\/old\\/(.*)", "/old/x")).toEqual(
      "/new/x"
    );
  });

  it("matches a rule when the URL has a query and keeps the query", async function () {
    const id = this.blog.id;

    await Redirects.set(id, [
      { from: "/old", to: "/new" },
      { from: "/old?a=1", to: "/exact" },
      { from: "/q", to: "/dest?x=1" },
      { from: "/h", to: "/dest#top" },
      { from: "\\/re\\/(.*)", to: "/moved/$1" },
    ]);

    expect(await Redirects.check(id, "/old?utm=1&b=2")).toEqual(
      "/new?utm=1&b=2"
    );
    expect(await Redirects.check(id, "/old?a=1")).toEqual("/exact");
    expect(await Redirects.check(id, "/q?utm=1")).toEqual("/dest?x=1");
    expect(await Redirects.check(id, "/h?utm=1")).toEqual("/dest?utm=1#top");
    expect(await Redirects.check(id, "/re/x?utm=1")).toEqual("/moved/x?utm=1");
    expect(await Redirects.check(id, "/none?utm=1")).toBeFalsy();
  });

  it("does not send a URL with a query to itself", async function () {
    const id = this.blog.id;

    await Redirects.set(id, [{ from: "/page", to: "/page?lang=en" }]);

    expect(await Redirects.check(id, "/page")).toEqual("/page?lang=en");
    expect(await Redirects.check(id, "/page?lang=en")).toBeFalsy();
  });

  it("rejects instead of throwing when an argument is invalid", async function () {
    await expectAsync(Redirects.list(123)).toBeRejected();
  });

  it("returns conflicts without a callback", async function () {
    const results = await Redirects.conflicts(this.blog, [
      { from: "/search", to: "/x" },
    ]);

    expect(results[0].type).toEqual("route");
  });
});
