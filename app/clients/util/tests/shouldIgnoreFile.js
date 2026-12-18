describe("clients/util/shouldIgnoreFile", function () {
  const shouldIgnoreFile = require("../shouldIgnoreFile");

  it("ignores a macOS folder icon file at any depth", function () {
    expect(shouldIgnoreFile("/Icon\r")).toBe(true);
    expect(shouldIgnoreFile("Icon\r")).toBe(true);
    expect(shouldIgnoreFile("/folder/Icon\r")).toBe(true);
    expect(shouldIgnoreFile("/a/b/Icon\r")).toBe(true);
    expect(shouldIgnoreFile("\\folder\\Icon\r")).toBe(true);
  });

  it("ignores a path inside a folder named Icon\\r", function () {
    expect(shouldIgnoreFile("/Icon\r/x.md")).toBe(true);
  });

  it("ignores other system files, with or without surrounding space", function () {
    expect(shouldIgnoreFile("/.DS_Store")).toBe(true);
    expect(shouldIgnoreFile("/a/Thumbs.db")).toBe(true);
    expect(shouldIgnoreFile("/notes.md~")).toBe(true);
    expect(shouldIgnoreFile("  /.DS_Store  ")).toBe(true);
  });

  it("keeps files that merely contain Icon", function () {
    expect(shouldIgnoreFile("/Icon")).toBe(false);
    expect(shouldIgnoreFile("/Icon.png")).toBe(false);
    expect(shouldIgnoreFile("/Icons/a.png")).toBe(false);
    expect(shouldIgnoreFile("/folder/Icon.md")).toBe(false);
    expect(shouldIgnoreFile("/my Icon\r folder/x.md")).toBe(false);
    expect(shouldIgnoreFile("/MyIcon\r")).toBe(false);
    expect(shouldIgnoreFile("/hello.md")).toBe(false);
  });

  it("keeps empty input", function () {
    expect(shouldIgnoreFile("")).toBe(false);
    expect(shouldIgnoreFile(null)).toBe(false);
    expect(shouldIgnoreFile(" \r ")).toBe(false);
  });
});
