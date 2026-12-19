const cheerio = require("cheerio");
const { render, zoomable, setByTemplate } = require("./index.js");

const runTest = async (html) => {
  const $ = cheerio.load(html);
  await render($, {});
  return $.html();
};

describe("zoom plugin", function () {
  global.test.blog();

  const folder = require("../../../storage/folder");

  it("reads the width of an image in the folder when it has none", async function () {
    // 450 pixels wide
    await folder.writeFrom(
      this.blog.id,
      "/wide.gif",
      __dirname + "/../image/tests-image.gif"
    );

    const $ = cheerio.load('<img src="/wide.gif"><img src="/missing.gif">');
    await render($, { blogID: this.blog.id });

    const [wide, missing] = $("img")
      .toArray()
      .map((e) => $(e));
    expect(wide.attr("data-action")).toBe("zoom");
    expect(wide.attr("data-width")).toBe("450");
    expect(wide.attr("width")).toBeUndefined();
    expect(missing.attr("data-action")).toBeUndefined();
  });

  it("halves the width of a retina image", async function () {
    await folder.writeFrom(
      this.blog.id,
      "/wide@2x.gif",
      __dirname + "/../image/tests-image.gif"
    );

    const $ = cheerio.load('<img src="/wide@2x.gif">');
    await render($, { blogID: this.blog.id });

    expect($("img").attr("data-width")).toBe("225");
    expect($("img").attr("data-action")).toBeUndefined();
  });

  it("remembers a file the sandbox cannot read", async function () {
    const sandbox = require("../../../sandbox");
    const error = Object.assign(new Error("x"), { code: "SANDBOX_FAILED" });
    const run = spyOn(sandbox, "run").and.callFake(() => Promise.reject(error));

    await folder.write(this.blog.id, "/fake.jpg", "not an image");

    for (let i = 0; i < 2; i++) {
      const $ = cheerio.load('<img src="/fake.jpg">');
      await render($, { blogID: this.blog.id });
      expect($("img").attr("data-width")).toBeUndefined();
    }

    expect(run).toHaveBeenCalledTimes(1);
  });

  it("does not remember a busy sandbox", async function () {
    const sandbox = require("../../../sandbox");
    const error = Object.assign(new Error("x"), { code: "SANDBOX_BUSY" });
    const run = spyOn(sandbox, "run").and.callFake(() => Promise.reject(error));

    await folder.write(this.blog.id, "/busy.jpg", "bytes");

    const lookup = () =>
      render(cheerio.load('<img src="/busy.jpg">'), { blogID: this.blog.id });

    // The transformer may try more than once within a lookup
    await lookup();
    const afterFirst = run.calls.count();
    expect(afterFirst).toBeGreaterThan(0);

    await lookup();
    expect(run.calls.count()).toBeGreaterThan(afterFirst);
  });

  it("does not fetch the width of a remote image", async function () {
    const $ = cheerio.load('<img src="https://example.com/a.jpg">');
    await render($, { blogID: this.blog.id });
    expect($("img").attr("data-width")).toBeUndefined();
  });

  it("marks a wide image with a width attribute for zoom", async () => {
    const html = '<img src="a.jpg" width="500">';
    const output = await runTest(html);
    expect(output).toContain('data-action="zoom"');
  });

  it("marks a wide image with a data-width attribute for zoom", async () => {
    const html = '<img src="a.jpg" data-width="500">';
    const output = await runTest(html);
    expect(output).toContain('data-action="zoom"');
  });

  it("does not mark a narrow image for zoom", async () => {
    const html = '<img src="a.jpg" width="200">';
    const output = await runTest(html);
    expect(output).not.toContain("data-action");
  });

  it("does not mark an image exactly at the minimum width", async () => {
    const html = '<img src="a.jpg" width="320">';
    const output = await runTest(html);
    expect(output).not.toContain("data-action");
  });

  it("marks an image one pixel wider than the minimum width", async () => {
    const html = '<img src="a.jpg" width="321">';
    const output = await runTest(html);
    expect(output).toContain('data-action="zoom"');
  });

  it("does not mark an image with no width attribute", async () => {
    const html = '<img src="a.jpg">';
    const output = await runTest(html);
    expect(output).not.toContain("data-action");
  });

  it("does not mark an image with a non-numeric width", async () => {
    const html = '<img src="a.jpg" width="notanumber">';
    const output = await runTest(html);
    expect(output).not.toContain("data-action");
  });

  it("does not mark an image nested inside a link", async () => {
    const html = '<a href="/x"><img src="a.jpg" width="500"></a>';
    const output = await runTest(html);
    expect(output).not.toContain("data-action");
  });

  it("does not mark an image whose src explicitly opts out with zoom=false", async () => {
    const html = '<img src="a.jpg?zoom=false" width="500">';
    const output = await runTest(html);
    expect(output).not.toContain("data-action");
  });

  it("marks an image with an unrelated query string", async () => {
    const html = '<img src="a.jpg?foo=bar" width="500">';
    const output = await runTest(html);
    expect(output).toContain('data-action="zoom"');
  });

  it("does not throw when the image has no src attribute", async () => {
    const html = '<img width="500">';
    const output = await runTest(html);
    expect(output).not.toContain("data-action");
  });

  it("is set by templates, not the site settings", () => {
    expect(setByTemplate).toBe(true);
  });

  it("gives new blogs no zoom setting of their own", () => {
    const { defaultList } = require("..");
    expect(defaultList.zoom).toBeUndefined();
  });

  it("exposes the same rule for one image", () => {
    const $ = cheerio.load(
      '<img id="a" src="a.jpg" width="500"><a href="/"><img id="b" src="b.jpg" width="500"></a>'
    );
    expect(zoomable($, $("#a")[0])).toBe(true);
    expect(zoomable($, $("#b")[0])).toBe(false);
  });

  it("handles multiple images independently", async () => {
    const html = '<img src="a.jpg" width="500"><img src="b.jpg" width="100">';
    const output = await runTest(html);
    const $ = cheerio.load(output);
    const images = $("img");
    expect($(images[0]).attr("data-action")).toBe("zoom");
    expect($(images[1]).attr("data-action")).toBeUndefined();
  });
});
