describe("rebuildDependents", function () {
  const rebuildDependents = require("../update/rebuildDependents");
  const Blog = require("../../models/blog");
  const Entry = require("../../models/entry");
  const client = require("../../models/client");

  it("uses sMembers and rejects with redis errors", async function () {
    spyOn(Blog, "get").and.callFake(async function () {
      return { id: "blog-1" };
    });

    spyOn(client, "sMembers").and.returnValue(
      Promise.reject(new Error("redis-fail"))
    );

    let error;

    try {
      await rebuildDependents("blog-1", "/post.md");
    } catch (err) {
      error = err;
    }

    expect(error).toEqual(jasmine.any(Error));
    expect(error.message).toBe("redis-fail");
  });

  it("iterates over dependent paths returned by sMembers", async function () {
    const paths = ["/a.md", "/b.md"];

    spyOn(Blog, "get").and.callFake(async function () {
      return { id: "blog-2" };
    });

    spyOn(client, "sMembers").and.callFake(function (key) {
      return Promise.resolve(
        key.indexOf("template_dependents") > -1 ? [] : paths
      );
    });

    spyOn(Entry, "get").and.callFake(function (_, __) {
      return Promise.resolve(null);
    });

    await rebuildDependents("blog-2", "/post.md");

    expect(client.sMembers).toHaveBeenCalled();
    expect(Entry.get.calls.count()).toBe(paths.length);
  });
});
