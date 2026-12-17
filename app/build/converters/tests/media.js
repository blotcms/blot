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
    const current = parent + "/current";

    beforeEach(async function () {
      const id = this.blog.id;

      for (const file of [
        "media/image1.png", // the layout before versioned directories
        "old/media/image1.png",
        "linked/media/image1.png",
        "current/media/image1.png",
      ])
        await assets.write(id, parent + "/" + file, "png");

      await assets.write(id, "_assets/" + hash("/Other.docx") + "/a.png", "x");

      spyOn(Entries, "getAllIDs").and.callFake(async () => ["/a", "/b"]);
      spyOn(Entry, "get").and.callFake(async () => [
        { html: '<img src="/' + parent + '/linked/media/image1.png">' },
        { deleted: true, html: '<img src="/' + parent + '/old/a.png">' },
      ]);
    });

    it("keeps everything under a day old without reading references", async function () {
      spyOn(references, "inUse").and.callThrough();

      expect(await media.removeOlder(this.blog.id, path, current)).toBe(0);
      expect(references.inUse).not.toHaveBeenCalled();
      expect((await assets.list(this.blog.id, parent)).sort()).toEqual([
        "current",
        "linked",
        "media",
        "old",
      ]);
    });

    it("deletes older unlinked versions and keeps the rest", async function () {
      const id = this.blog.id;
      const deleted = await media.removeOlder(
        id,
        path,
        current,
        Date.now() + TWO_DAYS
      );

      expect(deleted).toBe(2);
      expect((await assets.list(id, parent)).sort()).toEqual([
        "current",
        "linked",
      ]);
      expect(await assets.list(id, "_assets/" + hash("/Other.docx"))).toEqual([
        "a.png",
      ]);
    });
  });
});
