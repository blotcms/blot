describe("verify-discover", function () {
  require("./util/setup")();

  it("says a site that has turned Discover on is in it", async function () {
    await this.blog.update({ includeInDiscover: true });

    const res = await this.get("/verify/discover");
    const body = await res.json();

    expect(res.status).toEqual(200);
    expect(res.headers.get("cache-control")).toEqual("no-cache");
    expect(body).toEqual({ inDiscover: true });
  });

  it("says a site that hasn't is not", async function () {
    await this.blog.update({ includeInDiscover: false });

    const res = await this.get("/verify/discover");
    const body = await res.json();

    expect(res.status).toEqual(200);
    expect(body).toEqual({ inDiscover: false });
  });
});
