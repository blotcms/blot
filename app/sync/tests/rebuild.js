describe("rebuild", function () {
  // Each spec runs two or three full rebuilds, some with images to resize,
  // which take about half a second together. On a CI runner whose lanes are
  // starved (its test processes take 7-10 seconds to start, not 2, and log
  // Redis connection timeouts as they do) one build of a post with an image
  // took 8 seconds, so the spec timed out and its blog was removed while the
  // rebuild was still writing thumbnails into the blog's staging directory
  // (ENOTEMPTY), and its late expectations failed the next spec.
  global.test.timeout(30 * 1000);

  // Set up a test blog before each test
  global.test.blog();

  it("will rebuild entries on blog", async function () {
    const path = "/Hello.txt";

    await this.blog.write({ path, content: "Title: Hello" });
    await this.blog.rebuild();
    await this.blog.check({ path, title: "Hello" });

    await this.blog.write({ path, content: "Title: Bye" });
    await this.blog.rebuild();
    await this.blog.check({ path, title: "Bye" });
  });

  it("will rebuild cached images on blog", async function () {
    const path = "/Hello.txt";

    await this.blog.write({ path, content: "![](_image.png)" });
    await this.blog.write({
      path: "/_image.png",
      content: await global.test.fake.pngBuffer(),
    });
    await this.blog.rebuild();

    const entry = await this.blog.check({ path });

    expect(entry.html).toContain("/_image_cache/");

    await this.blog.rebuild({ imageCache: true });

    const rebuiltEntry = await this.blog.check({ path });

    expect(rebuiltEntry.html).not.toEqual(entry.html);
    expect(entry.thumbnail).toEqual(rebuiltEntry.thumbnail);
  });

  it("will rebuild entries with dependent files", async function () {
    const path = "/Posts/Hello.txt";

    await this.blog.write({ path, content: "![Image](/Public/image.png)" });
    await this.blog.write({
      path: "/Public/image.png",
      content: await global.test.fake.pngBuffer(),
    });

    await this.blog.rebuild();

    const entry = await this.blog.check({ path });

    expect(entry.dependencies).toEqual(["/Public/image.png"]);

    await this.blog.rebuild();
    await this.blog.check({ path });
  });

  it("will rebuild thumbnails on blog", async function () {
    const path = "/Hello.txt";

    await this.blog.write({ path, content: "![](_image.png)" });
    await this.blog.write({
      path: "/_image.png",
      content: await global.test.fake.pngBuffer(),
    });
    await this.blog.rebuild();

    const entry = await this.blog.check({ path });

    expect(entry.html).toContain("/_image_cache/");

    await this.blog.rebuild({ thumbnails: true });

    const rebuiltEntry = await this.blog.check({ path });

    expect(rebuiltEntry.html).toEqual(entry.html);
    // Made again, from the same image, into the directory named for it
    // (build/thumbnail/create), after the rebuild removed them all
    expect(rebuiltEntry.thumbnail).toEqual(entry.thumbnail);
    for (const size of Object.keys(rebuiltEntry.thumbnail))
      expect(
        await require("../../storage/assets").exists(
          this.blog.id,
          rebuiltEntry.thumbnail[size].path
        )
      ).toBe(true);
  });

  it("rebuilds files in nested folders", async function () {
    const paths = ["/a/One.txt", "/a/b/Two.txt", "/a/b/c/d/Three.txt"];

    for (const path of paths) {
      await this.blog.write({ path, content: "Title: " + path });
    }

    await this.blog.rebuild();

    for (const path of paths) {
      await this.blog.check({ path, title: path });
    }
  });

  it("rebuilds a directory with many files", async function () {
    const paths = [];

    for (let i = 0; i < 40; i++) paths.push(`/big/Post ${i}.txt`);

    for (const path of paths) {
      await this.blog.write({ path, content: "Title: " + path });
    }

    await this.blog.rebuild();

    for (const path of [paths[0], paths[20], paths[39]]) {
      await this.blog.check({ path, title: path });
    }
  }, 60000);

  it("keeps a folder post aggregate through a full rebuild", async function () {
    const Entry = require("../../models/entry");
    const getEntry = (id) => Entry.get(this.blog.id, id);

    await this.blog.write({ path: "/essay+/01 intro.md", content: "# Intro" });
    await this.blog.write({ path: "/essay+/02 body.md", content: "The body." });
    await this.blog.rebuild();

    const isAggregate = (html) =>
      html.includes("Intro") && html.includes("body");

    await this.blog.check({ path: "/essay", html: isAggregate });
    await this.blog.check({ path: "/essay+/01 intro.md", ignored: true });

    // A second rebuild with nothing changed must not drop the aggregate — it
    // lives at "/essay" with no file behind it, only the "/essay+" folder.
    await this.blog.rebuild();

    const afterRebuild = await this.blog.check({
      path: "/essay",
      html: isAggregate,
    });
    expect(afterRebuild.deleted).toBeFalsy();

    // And if the aggregate goes missing (e.g. an over-eager ghost sweep), a
    // full rebuild restores it from the "+" folder on disk.
    await Entry.drop(this.blog.id, "/essay");
    const dropped = await getEntry("/essay");
    expect(!dropped || dropped.deleted).toBeTruthy();

    await this.blog.rebuild();

    const restored = await this.blog.check({
      path: "/essay",
      html: isAggregate,
    });
    expect(restored.deleted).toBeFalsy();
  });

  it("drops a folder post aggregate when its + folder is emptied before a rebuild", async function () {
    const Entry = require("../../models/entry");
    const getEntry = (id) => Entry.get(this.blog.id, id);

    await this.blog.write({ path: "/essay+/01 intro.md", content: "# Intro" });
    await this.blog.write({ path: "/essay+/02 body.md", content: "The body." });
    await this.blog.rebuild();
    await this.blog.check({ path: "/essay" });

    // Every file leaves the folder but the (now empty) directory stays and no
    // deletion event is processed — only a later full rebuild runs. `walk`
    // only yields files, so the rebuild must still pick up the empty "+" dir.
    await this.blog.remove("/essay+/01 intro.md");
    await this.blog.remove("/essay+/02 body.md");
    await this.blog.rebuild();

    const after = await getEntry("/essay");
    expect(!after || after.deleted).toBeTruthy();
  });
});
