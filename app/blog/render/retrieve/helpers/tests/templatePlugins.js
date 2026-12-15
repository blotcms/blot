const templatePlugins = require("../templatePlugins");

describe("templatePlugins", function () {
  const on = { zoom: { enabled: true, options: {} }, katex: { enabled: true } };
  const off = { zoom: { enabled: false, options: {} } };

  it("uses the blog's setting when the template has no image_zoom", function () {
    expect(templatePlugins({ plugins: on }, { locals: {} })).toBe(on);
    expect(templatePlugins({ plugins: off }, { locals: {} })).toBe(off);
    expect(templatePlugins({ plugins: on }, undefined)).toBe(on);
  });

  it("turns zoom on when the template's image_zoom is true", function () {
    const result = templatePlugins(
      { plugins: off },
      { id: "blog_x:blog", locals: { image_zoom: true } }
    );
    expect(result.zoom.enabled).toBe(true);
    expect(off.zoom.enabled).toBe(false);
  });

  it("turns zoom off when the template's image_zoom is false", function () {
    const result = templatePlugins(
      { plugins: on },
      { id: "blog_x:blog", locals: { image_zoom: false } }
    );
    expect(result.zoom.enabled).toBe(false);
    expect(result.katex).toBe(on.katex);
    expect(on.zoom.enabled).toBe(true);
  });

  it("works for a blog with no zoom setting at all", function () {
    const result = templatePlugins(
      { plugins: {} },
      { id: "blog_x:blog", locals: { image_zoom: true } }
    );
    expect(result.zoom.enabled).toBe(true);
  });

  it("uses the blog's setting for a bundled template used directly", function () {
    expect(
      templatePlugins(
        { plugins: off },
        { id: "SITE:blog", locals: { image_zoom: true } }
      )
    ).toBe(off);
    expect(
      templatePlugins(
        { plugins: on },
        { id: "SITE:blog", locals: { image_zoom: false } }
      )
    ).toBe(on);
  });

  it("ignores an image_zoom that isn't a boolean", function () {
    expect(
      templatePlugins(
        { plugins: off },
        { id: "blog_x:blog", locals: { image_zoom: "yes" } }
      )
    ).toBe(off);
  });
});
