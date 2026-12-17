describe("restore", function () {
  global.test.blog();

  // populate() builds posts through pandoc, and each restore syncs the folder
  // and builds them again ("can run again" restores four times): under a
  // second on CI. On a starved runner the whole app/export lane has run ten
  // to fifteen times slower (48s against 3 to 5s), taking "brings a site
  // back" to 9s and "can run again" past 15s, so the limit only stops a hang
  global.test.timeout(60 * 1000);

  const fs = require("fs-extra");
  const { join } = require("path");
  const { ZipArchive } = require("archiver");
  const client = require("../../models/client");
  const Blog = require("../../models/blog");
  const Entry = require("../../models/entry");
  const Redirects = require("../../models/redirects");
  const NotFound = require("../../models/404");
  const Template = require("../../models/template");
  const folder = require("../../storage/folder");
  const assets = require("../../storage/assets");
  const randomString = (length) =>
    require("crypto")
      .randomBytes(length)
      .toString("hex")
      .replace(/[0-9]/g, (digit) => "abcdefghij"[digit])
      .slice(0, length);
  const blogExport = require("..");
  const { restore, isEmpty } = require("../restore");

  const tmp = join(require("../../helper/tempDir")(), "restore-spec");

  // Writes an archive with archiver, through fill(archive), to a local file
  async function zipTo(name, fill) {
    await fs.ensureDir(tmp);
    const path = join(tmp, name + "-" + randomString(8) + ".zip");
    const archive = new ZipArchive();
    const out = fs.createWriteStream(path);
    const closed = new Promise((resolve, reject) => {
      out.on("close", resolve);
      archive.on("error", reject);
    });
    archive.pipe(out);
    await fill(archive);
    await archive.finalize();
    await closed;
    return path;
  }

  function exportOf(blogID) {
    return zipTo("export", (archive) => blogExport.write(blogID, archive));
  }

  beforeEach(async function () {
    this.target = await Blog.create(this.user.uid, {
      handle: randomString(16),
    });
  });

  afterEach(async function () {
    await Blog.remove(this.target.id).catch(() => {});
    await fs.remove(tmp);
  });

  // A site with something of everything an export carries
  async function populate(blog) {
    await blog.update({
      title: "The old site",
      timeZone: "Europe/Paris",
      permalink: { format: "{{slug}}", custom: "", isCustom: false },
    });

    await assets.write(blog.id, "_avatars/me.png", "avatar");
    await blog.update({
      avatar: assets.url(blog.id, "_avatars/me.png"),
    });

    const template = await Template.create(blog.id, "mine", {
      locals: {
        logo: assets.url(blog.id, "_template_assets/logo.png"),
        color: "red",
      },
    });
    await assets.write(blog.id, "_template_assets/logo.png", "logo");
    await Template.setView(template.id, {
      name: "entry.html",
      content: "{{{entry.html}}}",
    });
    await Template.setView(template.id, {
      name: "archives.html",
      content: "<h1>Archive</h1>",
      url: "/archive",
    });
    await blog.update({ template: template.id });

    await blog.write({ path: "/post.txt", content: "# Undated\n\nHello" });
    await blog.write({
      path: "/Posts/dated.txt",
      content: "Date: 2019-03-04\n\n# Dated\n\nHi",
    });
    await blog.write({ path: "/images/a.txt", content: "not a post" });
    await folder.mkdir(blog.id, "/Drafts");
    await blog.rebuild();

    const post = await Entry.get(blog.id, "/post.txt");
    await client.set(Entry.key.url(blog.id, "/an-old-url"), post.id);

    await Redirects.set(blog.id, [
      { from: "/old", to: "/new" },
      { from: "/a", to: "/b" },
    ]);
    await NotFound.set(blog.id, "/missing");
    await NotFound.set(blog.id, "/ignored");
    await NotFound.ignore(blog.id, "/ignored");

    return { post, template };
  }

  it("brings a site back as it was", async function () {
    const { post } = await populate(this.blog);
    const zip = await exportOf(this.blog.id);

    const report = await restore(this.target.id, zip);
    const restored = await Blog.get({ id: this.target.id });

    expect(report.notices).toEqual([]);

    // Settings, with the new site's own handle and ID
    expect(restored.title).toBe("The old site");
    expect(restored.timeZone).toBe("Europe/Paris");
    expect(restored.handle).toBe(this.target.handle);
    expect(restored.avatar).toBe(assets.url(this.target.id, "_avatars/me.png"));
    expect(
      (await assets.read(this.target.id, "_avatars/me.png")).toString()
    ).toBe("avatar");

    // The template, installed, with its view URLs and asset links
    expect(restored.template).toBe(this.target.id + ":mine");
    const { views, metadata } = await Template.getAllViews(restored.template);
    expect(views["archives.html"].url).toBe("/archive");
    expect(views["entry.html"].content).toBe("{{{entry.html}}}");
    expect(metadata.locals.logo).toBe(
      assets.url(this.target.id, "_template_assets/logo.png")
    );
    expect(metadata.locals.color).toBe("red");

    // Entries keep their guid and the date an undated post had
    const entry = await Entry.get(this.target.id, "/post.txt");
    expect(entry.guid).toBe(post.guid);
    expect(entry.created).toBe(post.created);
    expect(entry.dateStamp).toBe(post.dateStamp);
    expect(entry.url).toBe(post.url);

    const dated = await Entry.get(this.target.id, "/Posts/dated.txt");
    expect(new Date(dated.dateStamp).getUTCFullYear()).toBe(2019);

    // The folder, empty directories too
    expect(
      (await folder.read(this.target.id, "/images/a.txt")).toString()
    ).toBe("not a post");
    expect((await folder.stat(this.target.id, "/Drafts")).isDirectory).toBe(
      true
    );

    // Old links, redirects and 404s
    expect(await client.get(Entry.key.url(this.target.id, "/an-old-url"))).toBe(
      entry.id
    );
    expect(
      (await Redirects.list(this.target.id)).map(({ from, to }) => ({
        from,
        to,
      }))
    ).toEqual([
      { from: "/old", to: "/new" },
      { from: "/a", to: "/b" },
    ]);
    const notFound = await NotFound.list(this.target.id);
    expect(notFound.list.map((item) => item.url)).toEqual(["/missing"]);
    expect(notFound.ignored.map((item) => item.url)).toEqual(["/ignored"]);

    expect(report.counts.files).toBe(3);
    expect(report.counts.templates).toBe(1);
    expect(await Entry.restoreHints.get(this.target.id, "/post.txt")).toBe(
      undefined
    );
  });

  it("keeps the addresses of posts which share a slug", async function () {
    await this.blog.update({
      permalink: { format: "{{slug}}", custom: "", isCustom: false },
    });

    // b.txt is built first, so it has /hello; a.txt, which a restore writes
    // first, has /hello-2
    await this.blog.write({ path: "/b.txt", content: "# Hello\n\nSecond" });
    await this.blog.rebuild();
    await this.blog.write({ path: "/a.txt", content: "# Hello\n\nFirst" });
    await this.blog.rebuild();

    expect((await Entry.get(this.blog.id, "/b.txt")).url).toBe("/hello");
    expect((await Entry.get(this.blog.id, "/a.txt")).url).toBe("/hello-2");

    const zip = await exportOf(this.blog.id);

    await restore(this.target.id, zip);

    expect((await Entry.get(this.target.id, "/b.txt")).url).toBe("/hello");
    expect((await Entry.get(this.target.id, "/a.txt")).url).toBe("/hello-2");
  });

  it("keeps the updated time of a folder post", async function () {
    // Sorts first and is skipped by the build, so it mustn't be the folder's
    // only trigger
    await this.blog.write({ path: "/Album+/_notes.txt", content: "Notes" });
    await this.blog.write({ path: "/Album+/a.txt", content: "First" });
    await this.blog.write({ path: "/Album+/b.txt", content: "Second" });
    await this.blog.rebuild();

    const album = await Entry.get(this.blog.id, "/Album");

    expect(album).toBeTruthy();

    const zip = await exportOf(this.blog.id);

    await new Promise((resolve) => setTimeout(resolve, 50));
    await restore(this.target.id, zip);

    const restored = await Entry.get(this.target.id, "/Album");

    expect(restored.contentHash).toBe(album.contentHash);
    expect(restored.updated).toBe(album.updated);
    expect(restored.guid).toBe(album.guid);
  });

  it("keeps a renamed template's identity, and installs it", async function () {
    const template = await Template.create(this.blog.id, "original", {});
    await Template.setView(template.id, { name: "entry.html", content: "x" });
    await Template.setMetadata(template.id, { name: "Renamed" });
    await this.blog.update({ template: template.id });

    const zip = await exportOf(this.blog.id);
    await restore(this.target.id, zip);

    const restored = await Blog.get({ id: this.target.id });
    expect(restored.template).toBe(this.target.id + ":original");

    const metadata = await Template.getMetadata(restored.template);
    expect(metadata.name).toBe("Renamed");
  });

  it("rewrites the old ID in a local template's files", async function () {
    const logo = assets.url(this.blog.id, "_template_assets/logo.png");
    await this.blog.write({
      path: "/Templates/local/style.css",
      content: "body { background: url(" + logo + "); }",
    });
    await this.blog.write({ path: "/Templates/local/photo.jpg", content: "x" });

    const zip = await exportOf(this.blog.id);
    await restore(this.target.id, zip);

    const css = (
      await folder.read(this.target.id, "/Templates/local/style.css")
    ).toString();
    expect(css).toContain(
      assets.url(this.target.id, "_template_assets/logo.png")
    );
    expect(css).not.toContain(this.blog.id);
  });

  it("can run again from any step without harm", async function () {
    const { post } = await populate(this.blog);
    const zip = await exportOf(this.blog.id);

    await restore(this.target.id, zip);

    for (const step of ["templates", "folder", "links"]) {
      await restore(this.target.id, zip, { state: { step } });
    }

    const entry = await Entry.get(this.target.id, "/post.txt");
    expect(entry.guid).toBe(post.guid);
    expect((await Redirects.list(this.target.id)).length).toBe(2);
  });

  it("doesn't restore into a site with files", async function () {
    const zip = await exportOf(this.blog.id);

    await folder.write(this.target.id, "/hello.txt", "hi");
    expect(await isEmpty(await Blog.get({ id: this.target.id }))).toBe(false);

    await expectAsync(restore(this.target.id, zip)).toBeRejectedWith(
      jasmine.objectContaining({ code: "ENOTEMPTY" })
    );
  });

  it("doesn't take a domain another site has", async function () {
    const domain = randomString(12) + ".example.com";
    await this.blog.update({ domain });

    const zip = await exportOf(this.blog.id);
    const report = await restore(this.target.id, zip);

    expect((await Blog.get({ id: this.target.id })).domain).toBeFalsy();
    expect(report.notices.map((n) => n.code)).toContain("domain");
  });

  it("refuses an archive which isn't an export", async function () {
    const zip = await zipTo("other", (archive) => {
      archive.append("hello", { name: "readme.txt" });
    });

    await expectAsync(restore(this.target.id, zip)).toBeRejectedWith(
      jasmine.objectContaining({ code: "EARCHIVE" })
    );
  });

  it("refuses paths which leave the archive", function () {
    const { checkPath } = require("../restore/archive");

    for (const name of [
      "../escape.txt",
      "folder/../../escape.txt",
      "/etc/passwd",
      "C:/windows.txt",
      "folder\\a.txt",
      "folder/a\u0000.txt",
      "folder/./a.txt",
    ]) {
      let error;
      try {
        checkPath(name);
      } catch (err) {
        error = err;
      }
      expect(error && error.code).toBe("EARCHIVE", name);
    }

    expect(() => checkPath("folder/a b/c.txt")).not.toThrow();
  });
});
