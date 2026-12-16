describe("internalLinks", function () {
  const cheerio = require("cheerio");
  const internalLinks = require("../internalLinks");
  const BLOT_CDN_TOKEN = require("../../../blog/render/replaceFolderLinks/cdnToken");

  beforeEach(function () {
    this.internalLinks = function (html, blogID) {
      const $ = cheerio.load(
        html,
        {
          decodeEntities: false,
          withDomLvl1: false, // this may cause issues?
        },
        false
      );

      return internalLinks($, blogID);
    };
  });

  it("keeps canonical internal links", function () {
    expect(this.internalLinks('<a href="/hey">Hey</a>')).toEqual(["/hey"]);
  });

  it("ignores external links", function () {
    expect(
      this.internalLinks('<a href="https://example.com/hey">Hey</a>')
    ).toEqual([]);
  });

  it("recovers the original path from a link baked before #2695", function () {
    const blogID = "blog_abc123";
    const baked = `${BLOT_CDN_TOKEN}/folder/v-deadbeef/${blogID}/photo.jpg`;

    expect(this.internalLinks(`<a href="${baked}">Photo</a>`, blogID)).toEqual([
      "/photo.jpg",
    ]);
    expect(this.internalLinks(`<a href="${baked}">Photo</a>`)).toEqual([]);
  });

  it("normalizes fragments and query strings to the base path", function () {
    expect(
      this.internalLinks(
        '<a href="/target#section">Section</a><a href="/target?x=1">Query</a><a href="/target?x=1#section">Both</a>'
      )
    ).toEqual(["/target"]);
  });

  it("deduplicates across canonical and variant internal links", function () {
    expect(
      this.internalLinks(
        '<a href="/target">Base</a><a href="/target#x">Fragment</a><a href="/target?y=1">Query</a>'
      )
    ).toEqual(["/target"]);
  });

  it("recovers the original path from a link baked by app/build/plugins/folderAssets", function () {
    const blogID = "blog_abc123";
    const baked = `${BLOT_CDN_TOKEN}/${blogID}/folder/v-deadbeef/photo.jpg`;

    expect(this.internalLinks(`<a href="${baked}">Photo</a>`, blogID)).toEqual([
      "/photo.jpg",
    ]);
  });

  it("normalizes fragments and query strings on a baked link", function () {
    const blogID = "blog_abc123";
    const baked = `${BLOT_CDN_TOKEN}/${blogID}/folder/v-deadbeef/target?x=1#section`;

    expect(this.internalLinks(`<a href="${baked}">Target</a>`, blogID)).toEqual(
      ["/target"]
    );
  });

  it("decodes a baked link's path, keeping an encoded '#' in a file name", function () {
    const blogID = "blog_abc123";
    const baked = `${BLOT_CDN_TOKEN}/${blogID}/folder/v-deadbeef/my%20post%231.txt?x=1#section`;

    expect(this.internalLinks(`<a href="${baked}">Post</a>`, blogID)).toEqual([
      "/my post#1.txt",
    ]);
  });

  it("ignores a baked link when no blogID is provided", function () {
    const baked = `${BLOT_CDN_TOKEN}/blog_abc123/folder/v-deadbeef/photo.jpg`;

    expect(this.internalLinks(`<a href="${baked}">Photo</a>`)).toEqual([]);
  });
});
