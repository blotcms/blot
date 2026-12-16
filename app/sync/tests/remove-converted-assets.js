describe("sync removing a converted file", function () {
  const sync = require("../index");
  const assets = require("../../storage/assets");
  const folder = require("../../storage/folder");
  const hash = require("../../helper/hash");
  const client = require("../../models/client");
  const Keys = require("../../helper/transformer/keys");

  global.test.blog();

  async function assetDirectory(blogID, path) {
    const found = [];

    for await (const relPath of assets.walk(blogID)) {
      if (relPath.indexOf("_assets/" + hash(path) + "/") === 0)
        found.push(relPath);
    }

    return found;
  }

  // Removes the file and syncs the path, as a client reporting the removal does
  async function removeAndSync(blog, path) {
    await folder.remove(blog.id, path);
    await sync(blog.id, function (syncFolder) {
      return syncFolder.update(path);
    });
  }

  it("deletes the _assets of a removed .docx", async function () {
    const path = "/Report.docx";
    const other = "/Other.docx";

    await this.blog.write({ path: path, content: "not a real docx" });
    await assets.write(this.blog.id, "_assets/" + hash(path) + "/a.png", "a");
    await assets.write(this.blog.id, "_assets/" + hash(other) + "/b.png", "b");

    await removeAndSync(this.blog, path);

    expect(await assetDirectory(this.blog.id, path)).toEqual([]);
    expect((await assetDirectory(this.blog.id, other)).length).toBe(1);
  });

  it("deletes the cached conversions which name the directory", async function () {
    const path = "/Report.docx";
    const keys = Keys(this.blog.id, "gdoc-images");
    const content = keys.content("c1");

    await this.blog.write({ path: path, content: "not a real docx" });
    await client.set(
      content,
      JSON.stringify({ output: "/_assets/" + hash(path) + "/a.png" })
    );
    await client.sAdd(keys.everything, [content]);

    await removeAndSync(this.blog, path);

    expect(await client.exists(content)).toBe(0);
    expect(await client.sMembers(keys.everything)).toEqual([]);
  });

  it("leaves _assets alone when an unrelated file is removed", async function () {
    const path = "/note.md";

    await this.blog.write({ path: path, content: "Hello" });
    await assets.write(this.blog.id, "_assets/" + hash(path) + "/a.png", "a");

    await removeAndSync(this.blog, path);

    expect((await assetDirectory(this.blog.id, path)).length).toBe(1);
  });

  it("removes the old path's directory when a file is renamed", async function () {
    const oldPath = "/Old.docx";
    const newPath = "/New.docx";

    await this.blog.write({ path: oldPath, content: "not a real docx" });
    await assets.write(
      this.blog.id,
      "_assets/" + hash(oldPath) + "/a.png",
      "a"
    );

    await folder.move(this.blog.id, oldPath, newPath);
    await assets.write(
      this.blog.id,
      "_assets/" + hash(newPath) + "/a.png",
      "a"
    );
    await sync(this.blog.id, async function (syncFolder) {
      await syncFolder.update(oldPath);
      await syncFolder.update(newPath);
    });

    expect(await assetDirectory(this.blog.id, oldPath)).toEqual([]);
    expect((await assetDirectory(this.blog.id, newPath)).length).toBe(1);
  });

  it("does not fail the removal when deleting _assets fails", async function () {
    const path = "/Report.docx";

    await this.blog.write({ path: path, content: "not a real docx" });
    await this.blog.rebuild();

    spyOn(console, "error");
    spyOn(assets, "remove").and.callFake(async function () {
      throw new Error("bucket down");
    });

    await removeAndSync(this.blog, path);

    expect(assets.remove).toHaveBeenCalled();
    expect(console.error).toHaveBeenCalled();
  });
});
