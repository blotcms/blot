const validName = require("../util/validName");

describe("onedrive validName", function () {
  it("accepts ordinary paths", function () {
    expect(validName("/Posts/hello world.txt")).toBe(true);
    expect(validName("a/b/c.jpg")).toBe(true);
    expect(validName("/desktop.ini")).toBe(true);
    expect(validName("/.hidden")).toBe(true);
  });

  it("rejects characters OneDrive refuses", function () {
    for (const c of ['"', "*", ":", "<", ">", "?", "\\", "|"]) {
      expect(validName("/a" + c + "b.txt")).toBe(false);
    }
  });

  it("rejects leading and trailing spaces and trailing dots", function () {
    expect(validName("/ a.txt")).toBe(false);
    expect(validName("/a.txt ")).toBe(false);
    expect(validName("/folder./a.txt")).toBe(false);
  });

  it("rejects device names with or without an extension", function () {
    expect(validName("/con")).toBe(false);
    expect(validName("/NUL.txt")).toBe(false);
    expect(validName("/docs/com1.md")).toBe(false);
    expect(validName("/lpt9")).toBe(false);
    expect(validName("/console.txt")).toBe(true);
  });

  it("rejects _vti_, .lock, empty paths and long names", function () {
    expect(validName("/a_vti_b.txt")).toBe(false);
    expect(validName("/.lock")).toBe(false);
    expect(validName("")).toBe(false);
    expect(validName("/")).toBe(false);
    expect(validName("/" + "a".repeat(256))).toBe(false);
    expect(validName("/" + "a".repeat(255))).toBe(true);
  });
});
