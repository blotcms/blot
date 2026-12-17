describe("load-blog", function () {
  const Blog = require("../../../models/blog");
  const loadBlog = require("../load-blog");

  // Runs the param handler and resolves with what it passed to next
  function run(req, handle) {
    return new Promise((resolve) => {
      loadBlog(req, { locals: {} }, (err) => resolve(err), handle);
    });
  }

  function request(blogs) {
    return { session: { uid: "user_a" }, user: { uid: "user_a", blogs } };
  }

  it("refuses a handle to an account with no sites", async function () {
    spyOn(Blog, "get");
    const req = request([]);

    const err = await run(req, "someones-site");

    expect(err instanceof Error).toBe(true);
    expect(err.message).toBe("No blog");
    expect(req.blog).toBeUndefined();
    expect(Blog.get).not.toHaveBeenCalled();
  });

  it("refuses another customer's site", async function () {
    spyOn(Blog, "get").and.returnValue(
      Promise.resolve({ id: "blog_b", handle: "other", owner: "user_b" })
    );
    const req = request(["blog_a"]);

    const err = await run(req, "other");

    expect(err instanceof Error).toBe(true);
    expect(err.message).toBe("No blog");
    expect(req.blog).toBeUndefined();
  });

  it("passes a request with no handle on, as before", async function () {
    const withSites = request(["blog_a"]);
    const withoutSites = request([]);

    expect(await run(withSites, "")).toBeUndefined();
    expect(await run(withoutSites, undefined)).toBeUndefined();
    expect(withSites.blog).toBeUndefined();
    expect(withoutSites.blog).toBeUndefined();
  });
});
