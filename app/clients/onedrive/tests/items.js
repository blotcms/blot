const items = require("../items");

describe("onedrive items", function () {
  global.test.blog();

  afterEach(async function () {
    await items.drop(this.blog.id);
  });

  it("is empty before anything is saved", async function () {
    expect((await items.load(this.blog.id)).size).toBe(0);
  });

  it("saves changes and removals in one go", async function () {
    const blogID = this.blog.id;

    await items.save(
      blogID,
      new Map([
        ["a", { n: "a.txt", p: "root", h: "x", s: 1 }],
        ["b", { n: "dir", p: "root", d: 1 }],
      ])
    );

    let map = await items.load(blogID);
    expect(map.get("a")).toEqual({ n: "a.txt", p: "root", h: "x", s: 1 });
    expect(map.get("b").d).toBe(1);

    await items.save(
      blogID,
      new Map([["a", { n: "renamed.txt", p: "b", h: "x", s: 1 }]]),
      ["b"]
    );

    map = await items.load(blogID);
    expect(map.size).toBe(1);
    expect(map.get("a").n).toBe("renamed.txt");
  });

  it("does nothing for an empty save", async function () {
    await items.save(this.blog.id, new Map(), []);
    expect((await items.load(this.blog.id)).size).toBe(0);
  });

  it("replaces the whole map", async function () {
    const blogID = this.blog.id;
    await items.save(blogID, new Map([["a", { n: "a", p: "r" }]]));
    await items.replace(blogID, new Map([["z", { n: "z", p: "r" }]]));

    const map = await items.load(blogID);
    expect([...map.keys()]).toEqual(["z"]);

    await items.replace(blogID, new Map());
    expect((await items.load(blogID)).size).toBe(0);
  });
});
