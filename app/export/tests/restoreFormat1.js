describe("restore of a format 1 export", function () {
  global.test.blog();

  const fs = require("fs-extra");
  const { join } = require("path");
  const crypto = require("crypto");
  const { ZipArchive } = require("archiver");
  const Blog = require("../../models/blog");
  const Entry = require("../../models/entry");
  const Template = require("../../models/template");
  const folder = require("../../storage/folder");
  const assets = require("../../storage/assets");
  const { restore } = require("../restore");

  const tmp = join(require("../../helper/tempDir")(), "restore-format1-spec");
  const OLD_ID = "blog_" + "a".repeat(32);

  // The zip Blot's export made before format 2, as it laid it out
  async function legacyZip() {
    await fs.ensureDir(tmp);
    const path = join(tmp, crypto.randomBytes(8).toString("hex") + ".zip");
    const archive = new ZipArchive();
    const out = fs.createWriteStream(path);
    const closed = new Promise((resolve, reject) => {
      out.on("close", resolve);
      archive.on("error", reject);
    });

    archive.pipe(out);

    const avatar = "https://cdn.example/" + OLD_ID + "/_avatars/me.png";

    archive.append(
      JSON.stringify({
        id: OLD_ID,
        owner: "someone_else",
        handle: "oldhandle",
        title: "A format 1 site",
        timeZone: "Asia/Tokyo",
        avatar,
        template: OLD_ID + ":mine",
        cacheID: 123,
        pretty: { url: "oldhandle.blot.im" },
      }),
      { name: "blog.json" }
    );
    archive.append("# Hello\n\nFrom before", { name: "folder/post.txt" });
    archive.append("[core]", { name: "folder/.git/config" });
    archive.append("avatar", { name: "static/_avatars/me.png" });
    archive.append("thumb", { name: "static/_thumbnails/t.jpg" });
    archive.append("{{{entry.html}}}", { name: "templates/mine/entry.html" });
    archive.append("<h1>Archives</h1>", {
      name: "templates/mine/archives.html",
    });
    archive.append(
      JSON.stringify({
        id: OLD_ID + ":mine",
        name: "mine",
        slug: "mine",
        owner: OLD_ID,
        shareID: "secret",
        cloneFrom: "SITE:blog",
        localEditing: false,
        locals: { color: "blue" },
      }),
      { name: "templates/mine/package.json" }
    );

    await archive.finalize();
    await closed;
    return path;
  }

  afterEach(async function () {
    await fs.remove(tmp);
  });

  it("restores its settings, folder, avatar and templates", async function () {
    const report = await restore(this.blog.id, await legacyZip());
    const blog = await Blog.get({ id: this.blog.id });

    expect(report.format).toBe(1);
    expect(report.lost).toEqual(["dates", "redirects", "404s", "view URLs"]);

    expect(blog.title).toBe("A format 1 site");
    expect(blog.timeZone).toBe("Asia/Tokyo");
    expect(blog.handle).toBe(this.blog.handle);
    expect(blog.owner).toBe(this.user.uid);
    expect(blog.avatar).toBe(
      "https://cdn.example/" + this.blog.id + "/_avatars/me.png"
    );
    expect(blog.template).toBe(this.blog.id + ":mine");

    expect(
      (await assets.read(this.blog.id, "_avatars/me.png")).toString()
    ).toBe("avatar");
    expect(await assets.exists(this.blog.id, "_thumbnails/t.jpg")).toBe(false);

    expect(await folder.exists(this.blog.id, "/.git/config")).toBe(false);
    expect(await Entry.get(this.blog.id, "/post.txt")).toBeDefined();

    const { views, metadata } = await Template.getAllViews(blog.template);
    expect(metadata.locals.color).toBe("blue");
    expect(metadata.shareID).toBe("");
    expect(views["entry.html"].content).toBe("{{{entry.html}}}");

    // The URL the site template gives the view, where the site template has it
    const site = await Template.getView("SITE:blog", "archives.html").catch(
      () => null
    );
    expect(views["archives.html"].url).toBe(
      site && site.url ? site.url : "/archives.html"
    );
  });
});
