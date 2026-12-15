describe("import destination", function () {
  const { parse, note } = require("../destination");

  it("is a ZIP unless a folder is chosen", function () {
    expect(parse({})).toEqual({ type: "zip" });
    expect(parse({ destination: "zip", folder: "/x" })).toEqual({
      type: "zip",
    });
  });

  it("normalises the folder, and an empty one is the root", function () {
    expect(
      parse({ destination: "folder", folder: " Imported/WordPress/ " })
    ).toEqual({ type: "folder", path: "/Imported/WordPress" });
    expect(parse({ destination: "folder", folder: "" })).toEqual({
      type: "folder",
      path: "/",
    });
  });

  it("refuses folders whose files would not be published as posts", function () {
    for (const folder of [
      "../x",
      "/_old",
      "/a/.hidden",
      "/Album+",
      "/Trailing.",
      "/Trailing /x",
      "/templates/x",
      "/Public",
    ]) {
      expect(() => parse({ destination: "folder", folder }))
        .withContext(folder)
        .toThrowError();
    }
  });

  it("allows Drafts and Pages, with a note", function () {
    expect(parse({ destination: "folder", folder: "/Drafts/Old" }).path).toBe(
      "/Drafts/Old"
    );
    expect(note("/Drafts/Old")).toMatch(/draft/);
    expect(note("/Pages")).toMatch(/page/);
    expect(note("/Imported")).toBe(null);
  });
});
