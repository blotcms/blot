describe("all tags", function () {
  require("../../../tests/util/setup")();

  it("lists all tags", async function () {
    await this.write({ path: "/a.txt", content: "Tags: abc\n\nFoo" });
    await this.write({ path: "/b.txt", content: "Tags: abc\n\nBar" });
    await this.write({ path: "/c.txt", content: "Tags: def\n\nBaz" });
    await this.write({ path: "/d.txt", content: "Tags: def\n\nQux" });
    await this.write({ path: "/e.txt", content: "Tags: def\n\nQuux" });

    await this.template({
      "entries.html": `<ul>{{#all_tags}}<li>{{tag}}</li>{{/all_tags}}</ul>`,
    });

    const res = await this.get("/");
    const body = await res.text();

    expect(res.status).toEqual(200);
    expect(body.trim()).toEqual("<ul><li>abc</li><li>def</li></ul>");
  });

  it("lists all tags with many posts", async function () {
    const tags = Array.from({ length: 100 }, (_, i) => `tag${i}`);
    const tagUsage = {};

    for (let i = 0; i < 200; i++) {
      const numTags = (i % 5) + 1; // Deterministically assign the number of tags
      const postTags = i % 2 ? tags.slice(0, numTags) : tags.slice(-numTags);
      for (const tag of postTags) {
        tagUsage[tag] = (tagUsage[tag] || 0) + 1;
      }
      // HTML, not text: a text post goes through pandoc, and 200 of
      // them, built one at a time, took this spec past its timeout on
      // a busy CI runner. The tags are read the same way from either.
      await this.blog.write({
        path: `/post${i}.html`,
        content: `Tags: ${postTags.join(", ")}\n\n<p>Content ${i}</p>`,
      });
    }

    await this.blog.rebuild();

    await this.template({
      "entries.html": `<ul>{{#all_tags}}<li>{{tag}} {{entries.length}}</li>{{/all_tags}}</ul>`,
    });

    const res = await this.get("/");
    const body = await res.text();

    expect(res.status).toEqual(200);
    expect(body.trim()).toEqual(
      "<ul><li>tag0 100</li><li>tag1 80</li><li>tag2 60</li><li>tag3 40</li><li>tag4 20</li><li>tag95 20</li><li>tag96 40</li><li>tag97 60</li><li>tag98 80</li><li>tag99 100</li></ul>"
    );
  }, 30000);

  it("respects template locals.path_prefix in all_tags", async function () {
    await this.write({ path: "/blog/a.txt", content: "Tags: abc\n\nA" });
    await this.write({ path: "/blog/b.txt", content: "Tags: abc, def\n\nB" });
    await this.write({ path: "/notes/c.txt", content: "Tags: def\n\nC" });

    // this.template reads locals from package metadata (second argument).
    await this.template(
      {
        "entries.html": `<ul>{{#all_tags}}<li>{{tag}} {{total}} {{entries.length}}</li>{{/all_tags}}</ul>`,
      },
      {
        locals: { path_prefix: "/blog/" },
      }
    );

    const res = await this.get("/");
    const body = await res.text();

    expect(res.status).toEqual(200);
    expect(body.trim()).toEqual("<ul><li>abc 2 2</li><li>def 1 1</li></ul>");
  });

  it("encodes slugs in all_tags output", async function () {
    await this.write({ path: "/a.txt", content: "Tags: Design/UI\n\nFoo" });

    await this.template({
      "entries.html": `{{#all_tags}}{{slug}}{{/all_tags}}`,
    });

    const res = await this.get("/");
    const body = await res.text();

    expect(res.status).toEqual(200);
    expect(body.trim()).toEqual("design%2Fui");
  });

  it("lists the posts with each tag, and the tag's URL", async function () {
    await this.write({ path: "/a.txt", content: "Title: A\nTags: abc\n\nFoo" });
    await this.write({
      path: "/b.txt",
      content: "Title: B\nTags: abc, d e\n\nBar",
    });

    for (const list of ["all_tags", "popular_tags"]) {
      await this.template({
        "entries.html": `{{#${list}}}<{{{url}}}:{{#entries}}{{title}}{{/entries}}>{{/${list}}}{{#${list}}}{{total}}{{/${list}}}`,
      });

      const res = await this.get("/");
      const body = await res.text();

      expect(res.status).toEqual(200);
      expect(body).toMatch(/<\/tagged\/abc:(AB|BA)>/);
      expect(body).toContain("</tagged/d-e:B>");
    }
  });
});

describe("all_tags cache", function () {
  const Tags = require("../../../../models/tags");
  const allTags = require("../all_tags");
  const cachedList = require("../../../../models/tags/cachedList");

  beforeEach(function () {
    cachedList._clear();
  });

  function makeReq(blog) {
    return {
      blog,
      template: { locals: {} },
      log: function () {},
    };
  }

  it("reuses cached tags for identical cacheIDs and path_prefix", async function () {
    spyOn(Tags, "list").and.callFake(async function () {
      return [{ name: "abc", slug: "abc", entries: ["1"] }];
    });

    const req = makeReq({ id: "blog-1", cacheID: 100 });

    await allTags(req, { locals: {} });
    await allTags(req, { locals: {} });
    expect(Tags.list).toHaveBeenCalledTimes(1);
  });

  it("refetches when cacheID changes", async function () {
    spyOn(Tags, "list").and.callFake(async function () {
      return [{ name: "abc", slug: "abc", entries: ["1"] }];
    });

    await allTags(makeReq({ id: "blog-1", cacheID: 100 }), { locals: {} });
    await allTags(makeReq({ id: "blog-1", cacheID: 101 }), { locals: {} });
    expect(Tags.list).toHaveBeenCalledTimes(2);
  });

  it("keys the cache on path_prefix as well as cacheID", async function () {
    spyOn(Tags, "list").and.callFake(async function () {
      return [{ name: "abc", slug: "abc", entries: ["1"] }];
    });

    const blog = { id: "blog-1", cacheID: 100 };

    await allTags(
      { ...makeReq(blog), template: { locals: { path_prefix: "/a/" } } },
      { locals: {} }
    );
    await allTags(
      { ...makeReq(blog), template: { locals: { path_prefix: "/b/" } } },
      { locals: {} }
    );
    expect(Tags.list).toHaveBeenCalledTimes(2);
  });

  it("does not confuse a numeric path_prefix (no filter) with the equivalent string (a real filter)", async function () {
    // models/tags/list.js's normalizePathPrefix treats a non-string as "no
    // filter" but normalizes the string "1" into "/1" - a naive String()
    // cache key would turn both into the same "1" and let one view's tags
    // leak into the other.
    spyOn(Tags, "list").and.callFake(async function () {
      return [{ name: "abc", slug: "abc", entries: ["1"] }];
    });

    const blog = { id: "blog-1", cacheID: 100 };

    await allTags(
      { ...makeReq(blog), template: { locals: { path_prefix: 1 } } },
      { locals: {} }
    );
    await allTags(
      { ...makeReq(blog), template: { locals: { path_prefix: "1" } } },
      { locals: {} }
    );
    expect(Tags.list).toHaveBeenCalledTimes(2);
    expect(Tags.list.calls.argsFor(0)[1].path_prefix).toBe(1);
    expect(Tags.list.calls.argsFor(1)[1].path_prefix).toBe("1");
  });

  it("returns isolated copies so caller mutations do not taint cache", async function () {
    spyOn(Tags, "list").and.callFake(async function () {
      return [{ name: "abc", slug: "abc", entries: ["1"] }];
    });

    const req = makeReq({ id: "blog-1", cacheID: 100 });

    const firstTags = await allTags(req, { locals: {} });
    firstTags[0].tag = "mutated";

    const secondTags = await allTags(req, { locals: {} });
    expect(secondTags[0].tag).toBe("abc");
  });

  it("shares the cache with preview requests", async function () {
    spyOn(Tags, "list").and.callFake(async function () {
      return [{ name: "abc", slug: "abc", entries: ["1"] }];
    });

    const req = makeReq({ id: "blog-1", cacheID: 100 });
    req.preview = true;

    await allTags(req, { locals: {} });
    await allTags(req, { locals: {} });
    expect(Tags.list).toHaveBeenCalledTimes(1);
  });

  it("restores all_tags_total_posts from the cache on a hit", async function () {
    spyOn(Tags, "list").and.callFake(async function () {
      return [
        { name: "abc", slug: "abc", entries: ["1", "2"] },
        { name: "def", slug: "def", entries: ["2"] },
      ];
    });

    const req = makeReq({ id: "blog-1", cacheID: 100 });

    await allTags(req, { locals: {} });
    const secondRes = { locals: {} };
    await allTags(req, secondRes);
    expect(secondRes.locals.all_tags_total_posts).toBe(2);
  });
});
