const templatePlugins = require("../templatePlugins");

describe("templatePlugins", function () {
  const on = { zoom: { enabled: true, options: {} }, katex: { enabled: true } };
  const off = { zoom: { enabled: false, options: {} } };

  it("has no zoom when the template has no image_zoom, whatever the blog's old setting", function () {
    expect(templatePlugins({ plugins: on }, { locals: {} }).zoom.enabled).toBe(
      false
    );
    expect(templatePlugins({ plugins: off }, { locals: {} })).toBe(off);
    expect(templatePlugins({ plugins: on }, undefined).zoom.enabled).toBe(
      false
    );
    expect(on.zoom.enabled).toBe(true);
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
  });

  it("follows a bundled template's own value too", function () {
    expect(
      templatePlugins(
        { plugins: off },
        { id: "SITE:blog", locals: { image_zoom: true } }
      ).zoom.enabled
    ).toBe(true);
    expect(
      templatePlugins(
        { plugins: on },
        { id: "SITE:blog", locals: { image_zoom: false } }
      ).zoom.enabled
    ).toBe(false);
  });

  it("works for a blog with no zoom setting at all", function () {
    const result = templatePlugins(
      { plugins: {} },
      { id: "blog_x:blog", locals: { image_zoom: true } }
    );
    expect(result.zoom.enabled).toBe(true);
  });

  it("treats an image_zoom that isn't true as off", function () {
    expect(
      templatePlugins(
        { plugins: on },
        { id: "blog_x:blog", locals: { image_zoom: "yes" } }
      ).zoom.enabled
    ).toBe(false);
  });
});
