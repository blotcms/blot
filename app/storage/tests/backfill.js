describe("storage/backfill", function () {
  global.test.blog();
  global.test.tmp();

  const s3 = require("storage/s3");
  const config = require("config");
  const fs = require("fs-extra");
  const join = require("path").join;
  const { backfill, summarise, failed, isOddKey } = require("storage/backfill");
  const useBucket = require("./minio");

  useBucket();

  let lines;

  // A directory of blogs' assets: blog_*/{path}
  async function populate(directory) {
    await fs.outputFile(
      join(directory, "blog_a/_thumbnails/x/small.jpg"),
      "small"
    );
    await fs.outputFile(join(directory, "blog_a/_avatars/me.png"), "avatar");
    await fs.outputFile(
      join(directory, "blog_b/_assets/doc/media/one.png"),
      "one"
    );
    await fs.outputFile(
      join(directory, "blog_b/_assets/doc/media/two.png"),
      "two"
    );
    await fs.outputFile(join(directory, "blog_c/_image_cache/c.jpg"), "cached");
    await fs.outputFile(join(directory, "notablog/file.txt"), "ignored");
    await fs.outputFile(join(directory, "stray.txt"), "ignored");
  }

  async function keys() {
    const found = {};
    for await (const entry of s3.listEntries("")) found[entry.key] = entry.size;
    return found;
  }

  async function run(options) {
    lines = [];

    return backfill(
      Object.assign(
        {
          directory: this.directory,
          log: function () {
            lines.push(Array.prototype.join.call(arguments, " "));
          },
        },
        options
      )
    );
  }

  // so the test blog can be removed (its assets are deleted from the bucket)
  afterEach(function () {
    config.storage.endpoint = process.env.BLOT_STORAGE_ENDPOINT;
    s3.reset();
  });

  beforeEach(async function () {
    this.directory = join(this.tmp, "static");
    await populate(this.directory);
  });

  it("uploads every file in blog directories and ignores everything else", async function () {
    const stats = await run.call(this);

    expect(stats.uploaded).toEqual(5);
    expect(stats.scanned).toEqual(5);
    expect(stats.blogs).toEqual(3);
    expect(stats.ignored).toEqual(2);
    expect(stats.errors).toEqual(0);
    expect(failed(stats, {})).toBe(false);
    expect(lines.join("\n")).toContain("ignoring 2 entries");

    expect(await keys()).toEqual({
      "blog_a/_avatars/me.png": 6,
      "blog_a/_thumbnails/x/small.jpg": 5,
      "blog_b/_assets/doc/media/one.png": 3,
      "blog_b/_assets/doc/media/two.png": 3,
      "blog_c/_image_cache/c.jpg": 6,
    });

    const object = await s3.head("blog_a/_avatars/me.png");

    expect(object.contentType).toEqual("image/png");
    expect(object.cacheControl).toEqual("public, max-age=31536000, immutable");
  });

  it("considers only the underscore directories, locally and in the bucket", async function () {
    const directory = this.directory;

    await fs.outputFile(
      join(directory, "blog_a/folder/local.txt"),
      "not an asset"
    );
    await fs.outputFile(join(directory, "blog_a/top.txt"), "not an asset");
    await s3.client().send(
      new (require("@aws-sdk/client-s3").PutObjectCommand)({
        Bucket: config.storage.bucket,
        Key: "blog_a/folder/x",
        Body: Buffer.from("folder content"),
      })
    );

    let stats = await run.call(this);

    expect(stats.scanned).toEqual(5);
    expect(stats.uploaded).toEqual(5);
    expect(Object.keys(await keys()).sort()).toEqual([
      "blog_a/_avatars/me.png",
      "blog_a/_thumbnails/x/small.jpg",
      "blog_a/folder/x",
      "blog_b/_assets/doc/media/one.png",
      "blog_b/_assets/doc/media/two.png",
      "blog_c/_image_cache/c.jpg",
    ]);

    // verify finds nothing wrong: the folder object in the bucket isn't
    // extraneous and the local non-asset files aren't missing from it
    stats = await run.call(this, { verify: true });

    expect(stats.scanned).toEqual(5);
    expect(stats.missing + stats.mismatched + stats.stale).toEqual(0);
    expect(stats.bySubdirectory["(top level)"]).toBeUndefined();
    expect(stats.bySubdirectory["folder"]).toBeUndefined();
    expect(failed(stats, { verify: true })).toBe(false);
  });

  it("uploads only what is missing or a different size", async function () {
    const directory = this.directory;

    await run.call(this);
    await fs.outputFile(
      join(directory, "blog_a/_avatars/me.png"),
      "a longer avatar"
    );
    await fs.outputFile(join(directory, "blog_c/_image_cache/new.jpg"), "new");

    let stats = await run.call(this);

    expect(stats.uploaded).toEqual(2);
    expect(stats.missing).toEqual(1);
    expect(stats.mismatched).toEqual(1);
    expect((await keys())["blog_a/_avatars/me.png"]).toEqual(15);

    stats = await run.call(this);

    expect(stats.uploaded).toEqual(0);
    expect(stats.scanned).toEqual(6);
  });

  it("re-uploads a file changed on disk since it was uploaded, even at the same size", async function () {
    const directory = this.directory;
    const file = join(directory, "blog_a/_avatars/me.png");

    await run.call(this);

    // a newer local overwrite of the same size whose upload failed
    await fs.outputFile(file, "AVATAR");
    const future = new Date(Date.now() + 60 * 60 * 1000);
    await fs.utimes(file, future, future);

    let stats = await run.call(this, { verify: true });

    expect(stats.stale).toEqual(1);
    expect(stats.missing + stats.mismatched).toEqual(0);
    expect(stats.bySubdirectory["_avatars"].stale).toEqual(1);
    expect(stats.bySubdirectory["_thumbnails"].stale).toEqual(0);
    expect(failed(stats, { verify: true })).toBe(true);
    expect(summarise(stats, { verify: true })).toContain(
      "Stale in the bucket (changed on disk since): 1"
    );
    expect(stats.uploaded).toEqual(0);

    stats = await run.call(this);

    expect(stats.stale).toEqual(1);
    expect(stats.uploaded).toEqual(1);

    const body = await s3.get("blog_a/_avatars/me.png");
    expect(
      Buffer.from(await body.Body.transformToByteArray()).toString()
    ).toEqual("AVATAR");
  });

  it("can be limited to one blog or resumed from one", async function () {
    let stats = await run.call(this, { blog: "blog_b" });

    expect(stats.uploaded).toEqual(2);
    expect(Object.keys(await keys()).length).toEqual(2);

    stats = await run.call(this, { from: "blog_b" });

    // blog_b is already complete
    expect(stats.blogs).toEqual(2);
    expect(stats.uploaded).toEqual(1);
    expect(Object.keys(await keys()).sort()).toEqual([
      "blog_b/_assets/doc/media/one.png",
      "blog_b/_assets/doc/media/two.png",
      "blog_c/_image_cache/c.jpg",
    ]);
  });

  it("reports a blog which isn't there as an error", async function () {
    const stats = await run.call(this, { blog: "blog_zzz" });

    expect(stats.errors).toEqual(1);
    expect(failed(stats, {})).toBe(true);
  });

  it("uploads with a concurrency of one", async function () {
    const stats = await run.call(this, { concurrency: 1 });

    expect(stats.uploaded).toEqual(5);
  });

  it("uploads nothing in a dry run, saying what it would", async function () {
    const stats = await run.call(this, { dryRun: true });

    expect(stats.uploaded).toEqual(0);
    expect(stats.missing).toEqual(5);
    expect(await keys()).toEqual({});
    expect(summarise(stats, { dryRun: true })).toContain(
      "Would upload 5 files"
    );
  });

  it("verifies, failing when files are missing or different, by directory", async function () {
    const directory = this.directory;

    await run.call(this, { blog: "blog_a" });
    await run.call(this, { blog: "blog_b" });
    await fs.outputFile(
      join(directory, "blog_b/_assets/doc/media/one.png"),
      "bigger than before"
    );

    let stats = await run.call(this, { verify: true });

    expect(stats.uploaded).toEqual(0);
    expect(stats.missing).toEqual(1);
    expect(stats.mismatched).toEqual(1);
    expect(stats.bySubdirectory["_assets"]).toEqual({
      scanned: 2,
      missing: 0,
      mismatched: 1,
      stale: 0,
    });
    expect(stats.bySubdirectory["_image_cache"]).toEqual({
      scanned: 1,
      missing: 1,
      mismatched: 0,
      stale: 0,
    });
    expect(stats.bySubdirectory["_avatars"]).toEqual({
      scanned: 1,
      missing: 0,
      mismatched: 0,
      stale: 0,
    });
    expect(failed(stats, { verify: true })).toBe(true);
    expect(Object.keys(await keys()).length).toEqual(4);

    await run.call(this);
    stats = await run.call(this, { verify: true });

    expect(stats.missing + stats.mismatched + stats.stale).toEqual(0);
    expect(failed(stats, { verify: true })).toBe(false);
  });

  it("lists keys which may not survive a plain URL", async function () {
    const directory = this.directory;
    const odd = [
      "_assets/a+b.png",
      "_assets/100%.png",
      "_assets/a#b.png",
      "_assets/what?.png",
      "_assets/café.png",
      "_assets/ lead.png",
      "_assets/trail .png/x.png",
      "_assets/back\\slash.png",
      "_assets/tab\tname.png",
    ];

    for (const relPath of odd) {
      await fs.outputFile(join(directory, "blog_c", relPath), "x");
    }

    const stats = await run.call(this, { dryRun: true });

    expect(stats.oddKeys.count).toEqual(odd.length - 1);
    expect(stats.oddKeys.keys).not.toContain("blog_c/_assets/trail .png/x.png");
    expect(stats.oddKeys.keys).toContain("blog_c/_assets/a+b.png");
    expect(summarise(stats, { dryRun: true })).toContain("a+b.png");

    expect(isOddKey("blog_c/_image_cache/0a1b-2c3d.jpg")).toBe(false);
    expect(isOddKey("blog_c/_assets/a b.png")).toBe(false);
  });

  it("counts errors and carries on", async function () {
    const directory = this.directory;

    const endpoint = config.storage.endpoint;
    let stats;

    config.storage.endpoint = "http://127.0.0.1:1";
    s3.reset();

    try {
      stats = await run.call(this);
    } finally {
      // so the test blog can be cleaned up
      config.storage.endpoint = endpoint;
      s3.reset();
    }

    // one failed listing for each blog
    expect(stats.errors).toEqual(3);
    expect(stats.uploaded).toEqual(0);
    expect(failed(stats, {})).toBe(true);
    expect(await fs.pathExists(join(directory, "blog_a/_avatars/me.png"))).toBe(
      true
    );
  }, 30000);

  it("prints progress as it goes", async function () {
    await run.call(this, { progressEvery: 2 });

    expect(
      lines.filter((line) => /^\[backfill\] blogs=/.test(line)).length
    ).toBeGreaterThan(2);
  });
});
