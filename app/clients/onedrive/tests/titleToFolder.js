const titleToFolder = require("../util/titleToFolder");

describe("onedrive titleToFolder", function () {
  it("keeps an ordinary title", function () {
    expect(titleToFolder("My blog")).toBe("My blog");
  });

  it("strips characters OneDrive refuses", function () {
    expect(titleToFolder('A/B: "C"?')).toBe("AB C");
  });

  it("strips trailing dots and spaces", function () {
    expect(titleToFolder("Notes... ")).toBe("Notes");
  });

  it("falls back to Untitled", function () {
    expect(titleToFolder("")).toBe("Untitled");
    expect(titleToFolder(undefined)).toBe("Untitled");
    expect(titleToFolder("???")).toBe("Untitled");
    expect(titleToFolder("con")).toBe("Untitled");
  });
});
