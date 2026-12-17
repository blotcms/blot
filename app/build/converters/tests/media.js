describe("converted document media", function () {
  const fs = require("fs-extra");
  const assets = require("../../../storage/assets");
  const folder = require("../../../storage/folder");
  const hash = require("../../../helper/hash");
  const sha1 = require("../../../helper/transformer/hash");
  const references = require("../../../storage/sweep/references");
  const Entries = require("../../../models/entries");
  const Entry = require("../../../models/entry");
  const rtf = require("../rtf");
  const media = require("../media");

  global.test.blog();

  const TWO_DAYS = 2 * 24 * 60 * 60 * 1000;
  const original = fs.readFileSync(__dirname + "/../rtf/tests/image.rtf");
  const changed = Buffer.from(
    original.toString("utf8").replace(/\}\s*$/, "{\\pard Changed\\par}\n}\n")
  );

  function sources(html) {
    return [...html.matchAll(/<img[^>]*src="([^"]+)"/g)].map((m) => m[1]);
  }

  async function convert(blog, path, data) {
    await folder.write(blog.id, path, data);
    const [html] = await rtf.read(blog, path);
    return sources(html);
  }

  it("puts each version's images in a directory of its own", async function () {
    const path = "/doc.rtf";
    const first = await convert(this.blog, path, original);
    const firstDir = "/_assets/" + hash(path) + "/" + sha1.buffer(original);

    expect(first.length).toBe(2);
    first.forEach((src) => expect(src.indexOf(firstDir + "/")).toBe(0));

    // The same bytes convert to the same directory
    expect(await convert(this.blog, path, original)).toEqual(first);

    const second = await convert(this.blog, path, changed);
    const secondDir = "/_assets/" + hash(path) + "/" + sha1.buffer(changed);

    expect(second.length).toBe(2);
    second.forEach((src) => expect(src.indexOf(secondDir + "/")).toBe(0));

    // The first version's images are still there, under their own URLs
    for (const src of first.concat(second)) {
      const data = await assets.read(this.blog.id, src);
      expect(data.subarray(1, 4).toString()).toBe("PNG");
    }
  });

  describe("removeOlder", function () {
    const path = "/Document.docx";
    const parent = "_assets/" + hash(path);
    const current = parent + "/" + "c".repeat(40);
    const older = "a".repeat(40);
    const linked = "b".repeat(40);
    const later = () => Date.now() + TWO_DAYS;

    async function children(blogID) {
      return (await assets.list(blogID, parent)).sort();
    }

    beforeEach(async function () {
      const id = this.blog.id;

      for (const child of [older, linked, current.slice(parent.length + 1)])
        await assets.write(id, parent + "/" + child + "/media/a.png", "png");

      await assets.write(id, "_assets/" + hash("/Other.docx") + "/a.png", "x");

      // The document's own entry links one version; another entry links
      // the old layout's media/, as a copy of the document used to
      const entries = {
        [path]: {
          html: '<img src="/' + parent + "/" + linked + '/media/a.png">',
        },
        "/copy.docx": { html: '<img src="/' + parent + '/media/a.png">' },
      };

      spyOn(Entries, "getAllIDs").and.callFake(async () =>
        Object.keys(entries)
      );
      spyOn(Entry, "get").and.callFake(async (blogID, ids) =>
        []
          .concat(ids)
          .map((id) => entries[id])
          .filter(Boolean)
      );
      spyOn(references, "inUse").and.callThrough();
    });

    it("keeps everything under a day old without reading references", async function () {
      expect(await media.removeOlder(this.blog.id, path, current)).toBe(0);
      expect(references.inUse).not.toHaveBeenCalled();
      expect((await children(this.blog.id)).length).toBe(3);
    });

    it("deletes an older version the entry doesn't link, without reading references", async function () {
      const id = this.blog.id;

      expect(await media.removeOlder(id, path, current, later())).toBe(1);
      expect(references.inUse).not.toHaveBeenCalled();
      expect(await children(id)).toEqual([linked, current.slice(-40)].sort());
      expect(await assets.list(id, "_assets/" + hash("/Other.docx"))).toEqual([
        "a.png",
      ]);
    });

    it("deletes the old layout only where nothing links it", async function () {
      const id = this.blog.id;

      await assets.write(id, parent + "/media/image1.png", "png");
      await assets.write(id, parent + "/Pictures/0.png", "png");

      expect(await media.removeOlder(id, path, current, later())).toBe(2);
      expect(references.inUse).toHaveBeenCalled();
      expect(await children(id)).toEqual(
        [linked, current.slice(-40), "media"].sort()
      );
    });
  });
});
