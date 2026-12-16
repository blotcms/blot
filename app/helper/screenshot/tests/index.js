const screenshot = require("../index.js");
const fs = require("fs-extra");
const hashFile = require("helper/hashFile");
const fixture = require("./fixture");

describe("screenshot plugin", function () {
  const { site, path, expectedPath } = fixture();

  it("creates matching screenshot", async function () {
    const expectedHash = await hashFile(expectedPath);
    await screenshot(site, path);
    expect(fs.existsSync(path)).toBe(true);
    const hash = await hashFile(path);

    if (hash !== expectedHash) {
      throw new Error(
        `Screenshot does not match expected hash, please check ./data/screenshot.png`
      );
    }

    fs.unlinkSync(path);
  });

  it("screenshots a page that responds with an error status", async function () {
    await screenshot(`${site}/not-found`, path);
    expect(fs.existsSync(path)).toBe(true);
    fs.unlinkSync(path);
  });
});
