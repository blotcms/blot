describe("minifyCSS", function () {
  const minifyCSS = require("../minifyCSS");

  it("minifies CSS", function () {
    expect(
      minifyCSS("a {\n  color: red;\n}\n/* note */\n.b { margin: 0px }")
    ).toBe("a{color:red}.b{margin:0}");
  });

  it("flattens nesting for older browsers", function () {
    expect(minifyCSS(".a { .b { color: red } }")).toBe(".a .b{color:red}");
  });

  it("returns an empty string for nothing", function () {
    expect(minifyCSS(undefined)).toBe("");
    expect(minifyCSS("")).toBe("");
  });

  it("returns the input when esbuild throws", function () {
    // esbuild's exports can't be spied on; it throws on a non-string
    const input = {};
    expect(minifyCSS(input)).toBe(input);
  });
});
