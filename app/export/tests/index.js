describe("export", function () {
  global.test.blog();

  const { ZipArchive } = require("archiver");
  const yauzl = require("yauzl");
  const client = require("../../models/client");
  const folder = require("../../storage/folder");
  const assets = require("../../storage/assets");
  const Entry = require("../../models/entry");
  const entryKey = require("../../models/entry/key");
  const Redirects = require("../../models/redirects");
  const NotFound = require("../../models/404");
  const Template = require("../../models/template");
  const blogExport = require("..");

  // { name: Buffer } for every entry of the zip
  async function unzip(buffer) {
    return new Promise((resolve, reject) => {
      yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zipfile) => {
        if (err) return reject(err);

        const files = {};

        zipfile.on("entry", (entry) => {
          zipfile.openReadStream(entry, (err, stream) => {
            if (err) return reject(err);
            const chunks = [];
            stream.on("data", (chunk) => chunks.push(chunk));
            stream.on("end", () => {
              files[entry.fileName] = Buffer.concat(chunks);
              zipfile.readEntry();
            });
            stream.on("error", reject);
          });
        });
        zipfile.on("end", () => resolve(files));
        zipfile.on("error", reject);
        zipfile.readEntry();
      });
    });
  }

  async function exportBlog(blogID, options) {
    const archive = new ZipArchive();
    const chunks = [];

    archive.on("data", (chunk) => chunks.push(chunk));

    const ended = new Promise((resolve, reject) => {
      archive.on("end", resolve);
      archive.on("error", reject);
    });

    const manifest = await blogExport.write(blogID, archive, options);
    await archive.finalize();
    await ended;

    return { manifest, files: await unzip(Buffer.concat(chunks)) };
  }

  function read(files, name) {
    expect(files[name]).toBeDefined(name);
    return JSON.parse(files[name].toString());
  }

  it("carries the settings, without the blog's own ID, owner or cache ID", async function () {
    await this.blog.update({ title: "Exported", timeZone: "Europe/Paris" });

    const { manifest, files } = await exportBlog(this.blog.id);
    const settings = read(files, "settings.json");

    expect(settings.title).toBe("Exported");
    expect(settings.timeZone).toBe("Europe/Paris");
    expect(settings.handle).toBe(this.blog.handle);
    expect(settings.permalink).toEqual(jasmine.any(Object));
    expect(settings.id).toBeUndefined();
    expect(settings.owner).toBeUndefined();
    expect(settings.cacheID).toBeUndefined();
    expect(settings.status).toBeUndefined();

    expect(read(files, blogExport.MANIFEST)).toEqual(manifest);
    expect(manifest.format).toBe(blogExport.FORMAT);
    expect(manifest.blogID).toBe(this.blog.id);
  });

  it("carries each entry's guid, dates and former URLs", async function () {
    await this.blog.write({ path: "/post.txt", content: "# Hello\n\nWorld" });
    await this.blog.rebuild();

    const entry = await Entry.get(this.blog.id, "/post.txt");
    await client.set(entryKey.url(this.blog.id, "/an-old-url"), entry.id);

    const { manifest, files } = await exportBlog(this.blog.id);
    const entries = read(files, "entries.json");

    expect(entries["/post.txt"]).toEqual({
      guid: entry.guid,
      created: entry.created,
      updated: entry.updated,
      dateStamp: entry.dateStamp,
      contentHash: entry.contentHash,
      url: entry.url,
      formerURLs: ["/an-old-url"],
    });
    expect(manifest.counts.entries).toBe(1);
  });

  it("carries redirects in order, and the 404 log with the ignored URLs", async function () {
    await Redirects.set(this.blog.id, [
      { from: "/b", to: "/c" },
      { from: "/a", to: "/d" },
    ]);
    await NotFound.set(this.blog.id, "/missing");
    await NotFound.set(this.blog.id, "/ignored");
    await NotFound.ignore(this.blog.id, "/ignored");

    const { files } = await exportBlog(this.blog.id);

    expect(read(files, "redirects.json")).toEqual([
      { from: "/b", to: "/c" },
      { from: "/a", to: "/d" },
    ]);

    const notFound = read(files, "404.json");
    expect(notFound.log.map((item) => item.url).sort()).toEqual([
      "/ignored",
      "/missing",
    ]);
    expect(notFound.log[0].at).toEqual(jasmine.any(Number));
    expect(notFound.ignored).toEqual(["/ignored"]);
  });

  it("carries dashboard templates in the folder package format", async function () {
    const template = await Template.create(this.blog.id, "mine", {
      locals: { color: "red" },
    });
    await Template.setView(template.id, {
      name: "archives.html",
      content: "<h1>{{title}}</h1>",
      url: "/archive",
    });
    await Template.setView(template.id, { name: "entry.html", content: "" });

    const { files } = await exportBlog(this.blog.id);

    expect(read(files, "templates.json")).toEqual([
      {
        id: template.id,
        slug: "mine",
        name: "mine",
        description: "",
        localEditing: false,
      },
    ]);

    const pkg = read(files, "templates/mine/package.json");
    expect(pkg.locals).toEqual({ color: "red" });
    expect(pkg.views["archives.html"].url).toBe("/archive");
    expect(pkg.shareID).toBeUndefined();
    expect(pkg.owner).toBeUndefined();

    expect(files["templates/mine/views/archives.html"].toString()).toBe(
      "<h1>{{title}}</h1>"
    );
    expect(files["templates/mine/views/entry.html"].toString()).toBe("");
  });

  it("carries the folder, empty directories included, without .git", async function () {
    await this.blog.write({ path: "/notes/nested/a.txt", content: "a" });
    await this.blog.write({ path: "/b.txt", content: "b" });
    await this.blog.write({ path: "/.git/config", content: "secret" });
    await this.blog.write({ path: "/repo/.git/HEAD", content: "ref" });
    await folder.mkdir(this.blog.id, "/empty");

    const { manifest, files } = await exportBlog(this.blog.id);

    expect(files["folder/b.txt"].toString()).toBe("b");
    expect(files["folder/notes/nested/a.txt"].toString()).toBe("a");
    expect(files["folder/empty/"]).toBeDefined();
    expect(files["folder/repo/"]).toBeDefined();
    expect(Object.keys(files).filter((name) => name.includes(".git"))).toEqual(
      []
    );
    expect(manifest.counts.files).toBe(2);
  });

  it("carries only the generated assets a rebuild can't make again", async function () {
    await assets.write(this.blog.id, "_avatars/me.png", "avatar");
    await assets.write(this.blog.id, "_template_assets/logo.png", "logo");
    await assets.write(this.blog.id, "_bookmark_screenshots/x.png", "shot");
    await assets.write(this.blog.id, "_thumbnails/t.jpg", "thumb");
    await assets.write(this.blog.id, "_image_cache/i.jpg", "image");

    const { manifest, files } = await exportBlog(this.blog.id);
    const names = Object.keys(files)
      .filter((name) => name.startsWith("assets/"))
      .sort();

    expect(names).toEqual([
      "assets/_avatars/me.png",
      "assets/_bookmark_screenshots/x.png",
      "assets/_template_assets/logo.png",
    ]);
    expect(files["assets/_avatars/me.png"].toString()).toBe("avatar");
    expect(manifest.counts.assets).toBe(3);
  });

  it("stops when aborted, before the manifest is written", async function () {
    await this.blog.write({ path: "/a.txt", content: "a" });

    const controller = new AbortController();
    controller.abort();

    await expectAsync(
      exportBlog(this.blog.id, { signal: controller.signal })
    ).toBeRejectedWith(jasmine.objectContaining({ code: "ABORT_ERR" }));
  });
});
