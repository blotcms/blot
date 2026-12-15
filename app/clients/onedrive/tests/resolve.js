// The pure part of a OneDrive sync: the item map as paths, a delta applied to
// it, and the steps between two listings. A mistake here removes or
// overwrites files in Blot's folder, so each case a delta can bring is
// covered.
describe("onedrive resolve", function () {
  const {
    listing,
    applyDelta,
    diff,
    entryOf,
    spare,
  } = require("../sync/resolve");

  const ROOT = "root";

  const map = (object) => new Map(Object.entries(object));

  const folderItem = (id, name, parent) => ({
    id,
    name,
    parentReference: { id: parent },
    folder: { childCount: 0 },
  });

  const fileItem = (id, name, parent, hash, size = 1) => ({
    id,
    name,
    parentReference: { id: parent },
    file: { hashes: { quickXorHash: hash } },
    size,
  });

  const deletedItem = (id, parent) => ({
    id,
    parentReference: { id: parent },
    deleted: { state: "deleted" },
  });

  // Runs a delta against a stored map and diffs the two listings
  function sync(stored, delta) {
    const applied = applyDelta(stored, delta, ROOT);
    return {
      applied,
      plan: diff(listing(stored, ROOT), listing(applied.items, ROOT)),
    };
  }

  const stored = () =>
    map({
      posts: { n: "Posts", p: ROOT, d: 1 },
      one: { n: "one.txt", p: "posts", h: "h1", s: 1 },
      deep: { n: "Deep", p: "posts", d: 1 },
      two: { n: "two.txt", p: "deep", h: "h2", s: 1 },
      top: { n: "top.txt", p: ROOT, h: "ht", s: 1 },
    });

  describe("entryOf", function () {
    it("keeps the name, parent, kind, hash and size", function () {
      expect(entryOf(fileItem("a", "a.txt", ROOT, "h", 5))).toEqual({
        n: "a.txt",
        p: ROOT,
        h: "h",
        s: 5,
      });
      expect(entryOf(folderItem("b", "B", ROOT))).toEqual({
        n: "B",
        p: ROOT,
        d: 1,
      });
    });

    it("keeps nothing for a deleted item or a package", function () {
      expect(entryOf(deletedItem("a", ROOT))).toBe(null);
      expect(
        entryOf({ id: "n", name: "Notebook", package: { type: "oneNote" } })
      ).toBe(null);
    });
  });

  describe("listing", function () {
    it("gives every item a path below the folder", function () {
      expect([...listing(stored(), ROOT)]).toEqual([
        ["/Posts", { id: "posts", dir: true, hash: null, size: 0 }],
        ["/Posts/one.txt", { id: "one", dir: false, hash: "h1", size: 1 }],
        ["/Posts/Deep", { id: "deep", dir: true, hash: null, size: 0 }],
        ["/Posts/Deep/two.txt", { id: "two", dir: false, hash: "h2", size: 1 }],
        ["/top.txt", { id: "top", dir: false, hash: "ht", size: 1 }],
      ]);
    });

    it("leaves out orphans and items outside the folder", function () {
      const items = map({
        a: { n: "a.txt", p: "unknown", h: "h" },
        b: { n: "b.txt", p: "elsewhere", h: "h" },
        elsewhere: { n: "Other", p: "approot", d: 1 },
        c: { n: "c.txt", p: ROOT, h: "h" },
      });
      expect([...listing(items, ROOT).keys()]).toEqual(["/c.txt"]);
    });

    it("leaves out ignored names and everything inside them", function () {
      const items = map({
        ds: { n: ".DS_Store", p: ROOT, h: "h" },
        tmp: { n: "draft.tmp", p: ROOT, d: 1 },
        inside: { n: "post.txt", p: "tmp", h: "h" },
        office: { n: "~$report.docx", p: ROOT, h: "h" },
        ok: { n: "post.txt", p: ROOT, h: "h" },
      });
      expect([...listing(items, ROOT).keys()]).toEqual(["/post.txt"]);
    });

    it("survives a cycle in the parents", function () {
      const items = map({
        x: { n: "x", p: "y", d: 1 },
        y: { n: "y", p: "x", d: 1 },
        z: { n: "z.txt", p: "x", h: "h" },
        ok: { n: "ok.txt", p: ROOT, h: "h" },
      });
      expect([...listing(items, ROOT).keys()]).toEqual(["/ok.txt"]);
    });

    it("spells names in NFC, as storage/folder does", function () {
      const items = map({ a: { n: "Café.txt", p: ROOT, h: "h" } });
      expect([...listing(items, ROOT).keys()]).toEqual(["/Café.txt"]);
    });
  });

  describe("applyDelta", function () {
    it("keeps the last occurrence of an item", function () {
      const { items, changed } = applyDelta(
        new Map(),
        [
          fileItem("a", "first.txt", ROOT, "h1"),
          fileItem("a", "second.txt", ROOT, "h2"),
        ],
        ROOT
      );
      expect(items.get("a").n).toBe("second.txt");
      expect(changed.get("a").h).toBe("h2");
    });

    it("removes a deleted folder with everything inside it", function () {
      const { items, removed, changed } = applyDelta(
        stored(),
        [deletedItem("posts", ROOT)],
        ROOT
      );
      expect([...items.keys()]).toEqual(["top"]);
      expect([...removed].sort()).toEqual(["deep", "one", "posts", "two"]);
      expect(changed.size).toBe(0);
    });

    it("keeps an item moved out of a folder deleted in the same delta", function () {
      const { items, removed } = applyDelta(
        stored(),
        [fileItem("one", "one.txt", ROOT, "h1"), deletedItem("posts", ROOT)],
        ROOT
      );
      expect(items.has("one")).toBe(true);
      expect(removed.has("one")).toBe(false);
    });

    it("keeps an item whose parent arrives later in the delta", function () {
      const { items } = applyDelta(
        new Map(),
        [
          fileItem("child", "c.txt", "newdir", "h"),
          folderItem("newdir", "New", ROOT),
        ],
        ROOT
      );
      expect([...listing(items, ROOT).keys()].sort()).toEqual([
        "/New",
        "/New/c.txt",
      ]);
    });

    it("reports the folder itself being deleted without changing the map", function () {
      const result = applyDelta(stored(), [deletedItem(ROOT, "approot")], ROOT);
      expect(result.rootDeleted).toBe(true);
      expect(result.items.size).toBe(5);
    });

    it("gives the folder's name, and leaves it out of the map", function () {
      const result = applyDelta(
        new Map(),
        [folderItem(ROOT, "Renamed site", "approot")],
        ROOT
      );
      expect(result.rootName).toBe("Renamed site");
      expect(result.items.has(ROOT)).toBe(false);
    });

    it("doesn't report an unchanged item as changed", function () {
      const { changed } = applyDelta(
        stored(),
        [fileItem("top", "top.txt", ROOT, "ht")],
        ROOT
      );
      expect(changed.size).toBe(0);
    });
  });

  describe("diff", function () {
    it("never moves onto a folder an earlier move filled", function () {
      const file = { id: "f", dir: false, hash: "h", size: 1 };
      const folder = { id: "c", dir: true };
      const before = new Map([
        ["/b", { id: "b", dir: true }],
        ["/b/a", file],
        ["/c", { id: "cc", dir: true }],
        ["/c/c", folder],
      ]);
      const after = new Map([
        ["/b", { id: "b", dir: true }],
        ["/c", { id: "cc", dir: true }],
        ["/d", { id: "d", dir: true }],
        ["/d/c", folder],
        ["/d/c/d", file],
      ]);
      const plan = diff(before, after);

      // Replaying the plan must leave the file in place
      const moved = plan.moves.map((m) => m.to);
      const fileArrives =
        moved.includes("/d/c/d") || plan.downloads.includes("/d/c/d");
      expect(fileArrives).toBe(true);
      const index = moved.indexOf("/d/c/d");
      if (index !== -1) expect(moved.slice(index + 1)).not.toContain("/d/c");
    });

    it("moves a renamed folder once, its files with it", function () {
      const { plan } = sync(stored(), [folderItem("posts", "Essays", ROOT)]);
      expect(plan).toEqual({
        removes: [],
        moves: [{ from: "/Posts", to: "/Essays", id: "posts" }],
        cleanup: [],
        mkdirs: [],
        downloads: [],
      });
    });

    it("moves a file between folders without downloading it", function () {
      const { plan } = sync(stored(), [
        fileItem("top", "top.txt", "deep", "ht"),
      ]);
      expect(plan.moves).toEqual([
        { from: "/top.txt", to: "/Posts/Deep/top.txt", id: "top" },
      ]);
      expect(plan.downloads).toEqual([]);
      expect(plan.removes).toEqual([]);
    });

    it("moves and then downloads a file moved and edited", function () {
      const { plan } = sync(stored(), [
        fileItem("top", "renamed.txt", ROOT, "new"),
      ]);
      expect(plan.moves).toEqual([
        { from: "/top.txt", to: "/renamed.txt", id: "top" },
      ]);
      expect(plan.downloads).toEqual(["/renamed.txt"]);
    });

    it("moves a file out of a folder that moved, from where it is by then", function () {
      const { plan } = sync(stored(), [
        folderItem("posts", "Essays", ROOT),
        fileItem("two", "two.txt", ROOT, "h2"),
      ]);
      expect(plan.moves).toEqual([
        { from: "/Posts", to: "/Essays", id: "posts" },
        { from: "/Essays/Deep/two.txt", to: "/two.txt", id: "two" },
      ]);
      expect(plan.downloads).toEqual([]);
    });

    it("removes a deleted folder once, deepest first", function () {
      const { plan } = sync(stored(), [
        deletedItem("deep", "posts"),
        deletedItem("top", ROOT),
      ]);
      expect(plan.removes).toEqual(["/Posts/Deep", "/top.txt"]);
      expect(plan.moves).toEqual([]);
      expect(plan.downloads).toEqual([]);
    });

    it("keeps a file deleted then recreated under the same name with the same bytes", function () {
      const { plan } = sync(stored(), [
        deletedItem("top", ROOT),
        fileItem("top2", "top.txt", ROOT, "ht"),
      ]);
      expect(plan).toEqual({
        removes: [],
        moves: [],
        cleanup: [],
        mkdirs: [],
        downloads: [],
      });
    });

    it("downloads a file deleted then recreated under the same name with new bytes", function () {
      const { plan } = sync(stored(), [
        deletedItem("top", ROOT),
        fileItem("top2", "top.txt", ROOT, "other"),
      ]);
      expect(plan.removes).toEqual([]);
      expect(plan.downloads).toEqual(["/top.txt"]);
    });

    it("replaces a folder deleted and recreated as a file", function () {
      const { plan } = sync(stored(), [
        deletedItem("posts", ROOT),
        fileItem("file", "Posts", ROOT, "hp"),
      ]);
      expect(plan.removes).toEqual(["/Posts"]);
      expect(plan.downloads).toEqual(["/Posts"]);
    });

    it("creates a folder and downloads a file which arrived before it", function () {
      const { plan } = sync(stored(), [
        fileItem("new", "new.txt", "nd", "hn"),
        folderItem("nd", "New", ROOT),
      ]);
      expect(plan.mkdirs).toEqual(["/New"]);
      expect(plan.downloads).toEqual(["/New/new.txt"]);
    });

    it("ignores a change outside the folder", function () {
      const { plan } = sync(stored(), [
        fileItem("x", "x.txt", "someone-else", "hx"),
      ]);
      expect(plan).toEqual({
        removes: [],
        moves: [],
        cleanup: [],
        mkdirs: [],
        downloads: [],
      });
    });

    it("removes a file renamed to an ignored name, and downloads one renamed back", function () {
      const hidden = sync(stored(), [fileItem("top", "top.txt~", ROOT, "ht")]);
      expect(hidden.plan.removes).toEqual(["/top.txt"]);
      expect(hidden.plan.moves).toEqual([]);

      const back = sync(hidden.applied.items, [
        fileItem("top", "top.txt", ROOT, "ht"),
      ]);
      expect(back.plan.downloads).toEqual(["/top.txt"]);
    });

    it("moves a file renamed only in case", function () {
      const { plan } = sync(stored(), [fileItem("top", "TOP.txt", ROOT, "ht")]);
      expect(plan.moves).toEqual([
        { from: "/top.txt", to: "/TOP.txt", id: "top" },
      ]);
      expect(plan.removes).toEqual([]);
      expect(plan.downloads).toEqual([]);
    });

    it("moves a folder renamed only in case", function () {
      const { plan } = sync(stored(), [folderItem("posts", "posts", ROOT)]);
      expect(plan.moves).toEqual([
        { from: "/Posts", to: "/posts", id: "posts" },
      ]);
      expect(plan.downloads).toEqual([]);
    });

    it("never moves one file over another which swapped names with it", function () {
      const items = map({
        a: { n: "a.txt", p: ROOT, h: "ha", s: 1 },
        b: { n: "b.txt", p: ROOT, h: "hb", s: 1 },
      });
      const { plan } = sync(items, [
        fileItem("a", "b.txt", ROOT, "ha"),
        fileItem("b", "a.txt", ROOT, "hb"),
      ]);
      // One is removed and downloaded afresh; nothing is overwritten
      expect(plan.removes).toEqual(["/a.txt"]);
      expect(plan.moves).toEqual([{ from: "/b.txt", to: "/a.txt", id: "b" }]);
      expect(plan.downloads).toEqual(["/b.txt"]);
    });

    it("orders a chain of renames so each destination is free", function () {
      const items = map({
        a: { n: "a.txt", p: ROOT, h: "ha", s: 1 },
        b: { n: "b.txt", p: ROOT, h: "hb", s: 1 },
      });
      const { plan } = sync(items, [
        fileItem("a", "b.txt", ROOT, "ha"),
        fileItem("b", "c.txt", ROOT, "hb"),
      ]);
      expect(plan.moves).toEqual([
        { from: "/b.txt", to: "/c.txt", id: "b" },
        { from: "/a.txt", to: "/b.txt", id: "a" },
      ]);
      expect(plan.removes).toEqual([]);
      expect(plan.downloads).toEqual([]);
    });

    it("lets a renamed file take the name of one deleted in the same delta", function () {
      const { plan } = sync(stored(), [
        deletedItem("top", ROOT),
        fileItem("one", "top.txt", ROOT, "h1"),
      ]);
      expect(plan.removes).toEqual(["/top.txt"]);
      expect(plan.moves).toEqual([
        { from: "/Posts/one.txt", to: "/top.txt", id: "one" },
      ]);
      expect(plan.downloads).toEqual([]);
    });

    it("downloads a file moved out of a folder deleted in the same delta", function () {
      const { plan } = sync(stored(), [
        fileItem("one", "one.txt", ROOT, "h1"),
        deletedItem("posts", ROOT),
      ]);
      expect(plan.removes).toEqual(["/Posts"]);
      expect(plan.moves).toEqual([]);
      expect(plan.downloads).toEqual(["/one.txt"]);
    });

    describe("against Blot's folder (a full enumeration)", function () {
      const local = (object) =>
        new Map(
          Object.entries(object).map(([path, dir]) => [
            path,
            { id: null, dir, hash: null, size: 1 },
          ])
        );

      it("removes what OneDrive lacks and lists every file to compare", function () {
        const plan = diff(
          local({
            "/Posts": true,
            "/Posts/one.txt": false,
            "/gone.txt": false,
            "/Old": true,
            "/Old/x.txt": false,
          }),
          listing(stored(), ROOT)
        );
        expect(plan.removes).toEqual(["/Old", "/gone.txt"]);
        expect(plan.moves).toEqual([]);
        expect(plan.mkdirs).toEqual(["/Posts/Deep"]);
        expect(plan.downloads).toEqual([
          "/top.txt",
          "/Posts/one.txt",
          "/Posts/Deep/two.txt",
        ]);
      });

      it("replaces a name whose case differs from OneDrive's", function () {
        const plan = diff(
          local({ "/TOP.txt": false }),
          listing(map({ top: { n: "top.txt", p: ROOT, h: "ht" } }), ROOT)
        );
        expect(plan.removes).toEqual(["/TOP.txt"]);
        expect(plan.downloads).toEqual(["/top.txt"]);
      });
    });
  });

  describe("IDs in another case", function () {
    it("lists children whose parent IDs differ in case", function () {
      const items = map({
        POSTS: { n: "Posts", p: "ROOT", d: 1 },
        one: { n: "one.txt", p: "posts", h: "h1" },
      });
      expect([...listing(items, ROOT).keys()]).toEqual([
        "/Posts",
        "/Posts/one.txt",
      ]);
    });

    it("replaces an item given again in another case rather than doubling it", function () {
      const { items, changed, removed } = applyDelta(
        stored(),
        [fileItem("TOP", "top.txt", "ROOT", "ht")],
        ROOT
      );
      expect(items.has("top")).toBe(false);
      expect(items.get("TOP").n).toBe("top.txt");
      expect([...changed.keys()]).toEqual(["TOP"]);
      expect([...removed]).toEqual(["top"]);
    });

    it("changes nothing in Blot's folder when only the case of IDs changes", function () {
      const { plan } = sync(stored(), [
        folderItem("POSTS", "Posts", "ROOT"),
        fileItem("ONE", "one.txt", "POSTS", "h1"),
        fileItem("TOP", "top.txt", "ROOT", "ht"),
      ]);
      expect(plan).toEqual({
        removes: [],
        moves: [],
        cleanup: [],
        mkdirs: [],
        downloads: [],
      });
    });

    it("moves an item renamed and given in another case", function () {
      const { plan } = sync(stored(), [
        fileItem("TOP", "renamed.txt", ROOT, "ht"),
      ]);
      expect(plan.moves).toEqual([
        { from: "/top.txt", to: "/renamed.txt", id: "TOP" },
      ]);
      expect(plan.removes).toEqual([]);
    });

    it("notes that the delta listed the folder itself", function () {
      expect(
        applyDelta(new Map(), [folderItem("ROOT", "Site", "app")], ROOT)
          .rootSeen
      ).toBe(true);
      expect(applyDelta(new Map(), [], ROOT).rootSeen).toBe(false);
    });
  });

  describe("spare", function () {
    const local = new Map(
      [
        "/Old",
        "/Old/a.txt",
        "/Old/b?.txt",
        "/Old/Sub",
        "/Old/Sub/c.txt",
        "/gone.txt",
      ].map((path) => [path, {}])
    );
    const refused = (path) => path.includes("?");

    it("removes a folder's other contents rather than the folder holding a kept path", function () {
      expect(spare(["/Old", "/gone.txt"], local, refused)).toEqual([
        "/Old/Sub",
        "/Old/a.txt",
        "/gone.txt",
      ]);
    });

    it("never removes a kept path itself", function () {
      expect(spare(["/Old/b?.txt"], local, refused)).toEqual([]);
    });
  });
});
