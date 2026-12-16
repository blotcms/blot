describe("tempDir", function () {
  const tempDir = require("../tempDir");
  const fs = require("fs-extra");

  it("returns the temporary directory", function () {
    expect(tempDir()).toMatch(/\/$/);
  });

  it("reports a path outside the temporary directory", async function () {
    expect(await tempDir.isInside(__dirname)).toEqual(false);
  });

  it("rejects a path that does not exist", async function () {
    let message;

    try {
      await tempDir.isInside(__dirname + "/foo.jpg");
    } catch (err) {
      message = err.message;
    }

    expect(message).toMatch(/does not point to a file/);
  });

  it("checks a valid dir", async function () {
    const validDir = tempDir() + "foo";

    await fs.mkdir(validDir);

    expect(await tempDir.isInside(validDir)).toEqual(true);

    await fs.rmdir(validDir);
  });
});
