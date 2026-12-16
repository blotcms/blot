// TODO add test to ensure case-sensitive lowercase paths
// work because dev machine has case-insensitive file-system
// but test server and production server do not.

describe("thumbnail", function () {
  global.test.blog();
  global.test.tmp();

  const he = require("he");
  const folder = require("../../../storage/folder");
  const sharp = require("sharp");
  const assets = require("../../../storage/assets");

  it("links cached thumbnails without asking the bucket whether they are there", async function () {
    const thumbnail = require("../index");
    const imagePath = "/portrait.jpg";
    const html = '<img src="' + imagePath + '">';

    await folder.writeFrom(
      this.blog.id,
      imagePath,
      __dirname + "/images/" + imagePath
    );

    const first = await thumbnail(this.blog, "/post.txt", {}, html);

    // Gone some way other than a routine removal: the sweep's to repair
    for (const size of Object.keys(first))
      await assets.remove(this.blog.id, first[size].path);

    const second = await thumbnail(this.blog, "/post.txt", {}, html);

    expect(second).toEqual(first);
    expect(await assets.exists(this.blog.id, first.small.path)).toBe(false);
  });

  it("creates thumbnails", async function () {
    const thumbnail = require("../index");
    const metadata = {};
    const imagePath = "/portrait.jpg";
    const html = '<img src="' + imagePath + '">';
    const path = "/post.txt";

    await folder.writeFrom(
      this.blog.id,
      imagePath,
      __dirname + "/images/" + imagePath
    );
    const result = await thumbnail(this.blog, path, metadata, html);

    expect(result).toEqual(jasmine.any(Object));
    expect(result.small).toEqual(jasmine.any(Object));
  });

  it("creates thumbnails from svg images", async function () {
    const thumbnail = require("../index");
    const metadata = {};
    const imagePath = "/chart.svg";
    const html = '<img src="' + imagePath + '">';
    const path = "/post.txt";

    await folder.writeFrom(
      this.blog.id,
      imagePath,
      __dirname + "/images/" + imagePath
    );
    const result = await thumbnail(this.blog, path, metadata, html);

    expect(result).toEqual(jasmine.any(Object));
    expect(result.small).toEqual(jasmine.any(Object));
  });

  it("creates thumbnails from gif images", async function () {
    const thumbnail = require("../index");
    const metadata = {};
    const imagePath = "/cube.gif";
    const html = '<img src="' + imagePath + '">';
    const path = "/post.txt";

    await folder.writeFrom(
      this.blog.id,
      imagePath,
      __dirname + "/images/" + imagePath
    );
    const result = await thumbnail(this.blog, path, metadata, html);

    expect(result).toEqual(jasmine.any(Object));
    expect(result.small).toEqual(jasmine.any(Object));
  });

  it("creates a thumbnail for photos whose name has been HTML encoded", async function () {
    const thumbnail = require("../index");
    const metadata = {};
    const imagePath = "/portrait's.jpg";
    const html = `<img src="${he.encode(imagePath)}">`;
    const path = "/post.txt";

    await folder.writeFrom(
      this.blog.id,
      imagePath,
      __dirname + "/images/portrait.jpg"
    );
    const result = await thumbnail(this.blog, path, metadata, html);

    expect(result).toEqual(jasmine.any(Object));
    expect(result.small).toEqual(jasmine.any(Object));
  });

  it("creates thumbnails from an <img src> already baked into a %%BLOT_CDN%% URL (app/build/plugins/folderAssets)", async function () {
    const thumbnail = require("../index");
    const BLOT_CDN_TOKEN = require("../../../blog/render/replaceFolderLinks/cdnToken");
    const metadata = {};
    const imagePath = "/portrait.jpg";
    // This mirrors the shape app/build/plugins/folderAssets bakes into
    // entry.html at build time, before Thumbnail() is called on that same
    // html in app/build/index.js - the src is no longer the plain local
    // path, it's a %%BLOT_CDN%%-prefixed, versioned CDN URL.
    const bakedSrc = `${BLOT_CDN_TOKEN}/${this.blog.id}/folder/v-deadbeef${imagePath}`;
    const html = `<img src="${bakedSrc}">`;
    const path = "/post.txt";

    await folder.writeFrom(
      this.blog.id,
      imagePath,
      __dirname + "/images/" + imagePath
    );
    const result = await thumbnail(this.blog, path, metadata, html);

    expect(result).toEqual(jasmine.any(Object));
    expect(result.small).toEqual(jasmine.any(Object));
  });

  it("decodes a baked %%BLOT_CDN%% URL whose file name contains '#'", async function () {
    const thumbnail = require("../index");
    const BLOT_CDN_TOKEN = require("../../../blog/render/replaceFolderLinks/cdnToken");
    const {
      encodeFolderPath,
    } = require("../../../blog/render/replaceFolderLinks/shared");
    const imagePath = "/hero #1.jpg";
    const html = `<img src="${BLOT_CDN_TOKEN}/${this.blog.id}/folder/v-deadbeef${encodeFolderPath(imagePath)}">`;

    await folder.writeFrom(
      this.blog.id,
      imagePath,
      __dirname + "/images/portrait.jpg"
    );
    const result = await thumbnail(this.blog, "/post.txt", {}, html);

    expect(result).toEqual(jasmine.any(Object));
    expect(result.small).toEqual(jasmine.any(Object));
  });

  it("ignores a query string or fragment on a baked %%BLOT_CDN%% URL", async function () {
    const thumbnail = require("../index");
    const BLOT_CDN_TOKEN = require("../../../blog/render/replaceFolderLinks/cdnToken");
    const imagePath = "/portrait.jpg";
    const html = `<img src="${BLOT_CDN_TOKEN}/${this.blog.id}/folder/v-deadbeef${imagePath}?static=1#x">`;

    await folder.writeFrom(
      this.blog.id,
      imagePath,
      __dirname + "/images/" + imagePath
    );
    const result = await thumbnail(this.blog, "/post.txt", {}, html);

    expect(result).toEqual(jasmine.any(Object));
    expect(result.small).toEqual(jasmine.any(Object));
  });

  it("creates thumbnails from an <img src> baked before #2695 into a %%BLOT_CDN%% URL", async function () {
    const thumbnail = require("../index");
    const BLOT_CDN_TOKEN = require("../../../blog/render/replaceFolderLinks/cdnToken");
    const imagePath = "/portrait.jpg";
    const html = `<img src="${BLOT_CDN_TOKEN}/folder/v-deadbeef/${this.blog.id}${imagePath}">`;

    await folder.writeFrom(
      this.blog.id,
      imagePath,
      __dirname + "/images/" + imagePath
    );
    const result = await thumbnail(this.blog, "/post.txt", {}, html);

    expect(result).toEqual(jasmine.any(Object));
    expect(result.small).toEqual(jasmine.any(Object));
  });

  it("does not create thumbnails if there are none", async function () {
    const thumbnail = require("../index");
    const metadata = {};
    const html = "<p>Hello, world!</p>";
    const path = "/post.txt";

    const result = await thumbnail(this.blog, path, metadata, html);

    expect(result).toBe(null);
  });

  it("should preserve the P3 ICC profile of the input image", async function () {
    const thumbnail = require("../index");
    const metadata = {};
    const imagePath = "/p3.jpg";
    const html = `<img src="${imagePath}">`;
    const path = "/post.txt";

    await folder.writeFrom(
      this.blog.id,
      imagePath,
      __dirname + "/images/p3.jpg"
    );
    const result = await thumbnail(this.blog, path, metadata, html);

    expect(result).toEqual(jasmine.any(Object));
    expect(result.small).toEqual(jasmine.any(Object));

    const outputPath = await assets.ensureLocal(
      this.blog.id,
      result.large.path
    );
    const outputMetadata = await sharp(outputPath).metadata();

    expect(outputMetadata.icc).toBeDefined();
    expect(outputMetadata.icc).toContain("P3"); // Ensure it is preserved
  });
});
