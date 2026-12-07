const { join } = require("path");
const insideDirectory = require("../inside_directory");

describe("import directory containment", function () {
  const imports = join("/tmp", "import");
  const blog = join(imports, "blog_1");
  // How importDirectoryParam builds the path from the decoded :importID
  const importDirectory = (importID) => join(blog, importID);

  it("accepts an import inside the site's own directory", function () {
    expect(insideDirectory(blog, importDirectory("Feed-1.abc"))).toBe(true);
    expect(insideDirectory(blog, importDirectory("..Feed"))).toBe(true);
  });

  it("rejects the site's directory itself", function () {
    expect(insideDirectory(blog, importDirectory("."))).toBe(false);
    expect(insideDirectory(blog, importDirectory(""))).toBe(false);
  });

  it("rejects a path out of the site's directory", function () {
    // "..%2Fblog_2%2FFeed-1.abc", which Express decodes
    expect(insideDirectory(blog, importDirectory("../blog_2/Feed-1.abc"))).toBe(
      false
    );
    expect(insideDirectory(blog, importDirectory(".."))).toBe(false);
    expect(insideDirectory(blog, "/etc")).toBe(false);
  });

  it("rejects another site's directory whose ID starts the same", function () {
    expect(
      insideDirectory(blog, importDirectory("../blog_12/Feed-1.abc"))
    ).toBe(false);
    expect(insideDirectory(blog, join(imports, "blog_1x", "Feed-1.abc"))).toBe(
      false
    );
  });
});
