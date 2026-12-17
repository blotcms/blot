describe("scripts/entry/rebuild-old-folder-links", function () {
  const { hasOldFolderLinks } = require("../rebuild-old-folder-links");

  it("finds links built before #2695", function () {
    expect(
      hasOldFolderLinks({
        html: '<img src="%%BLOT_CDN%%/folder/v-1a2b3c4d/blog_1/a.jpg">',
      })
    ).toBe(true);
    expect(
      hasOldFolderLinks({
        html: "<p>Hi</p>",
        teaser: '<img src="%%BLOT_CDN%%/folder/v-1a2b3c4d/blog_1/a.jpg">',
      })
    ).toBe(true);
  });

  it("leaves links in the current form", function () {
    expect(
      hasOldFolderLinks({
        html: '<img src="%%BLOT_CDN%%/blog_1/folder/v-1a2b3c4d/a.jpg">',
      })
    ).toBe(false);
  });

  it("leaves entries without folder links", function () {
    expect(hasOldFolderLinks({ html: "<p>Hi</p>" })).toBe(false);
    expect(hasOldFolderLinks({})).toBe(false);
  });
});
