describe("build/converters/enabled", function () {
  const converters = require("../index");
  const enabledConverters = require("../enabled");

  it("ensures all converters expose stable ids", function () {
    const ids = converters.map(function (converter) {
      return converter.id;
    });

    ids.forEach(function (id) {
      expect(typeof id).toBe("string");
      expect(id.length).toBeGreaterThan(0);
    });

    expect(new Set(ids).size).toBe(ids.length);
  });

  it("returns all converters when blog preferences are missing", function () {
    const enabled = enabledConverters({ id: "blog" });

    expect(enabled.length).toBe(converters.length);
  });

  it("filters disabled converters", function () {
    const enabled = enabledConverters({
      id: "blog",
      converters: {
        img: false,
      },
    });

    const ids = enabled.map(function (converter) {
      return converter.id;
    });

    expect(ids).not.toContain("img");
  });

  it("normalizes non-boolean preferences before filtering", function () {
    const enabled = enabledConverters({
      id: "blog",
      converters: {
        img: "off",
      },
    });

    const ids = enabled.map(function (converter) {
      return converter.id;
    });

    expect(ids).not.toContain("img");
  });

  it("treats disabled image files as wrong type", function () {
    const enabled = enabledConverters({
      id: "blog",
      converters: {
        img: false,
      },
    });

    const canConvertImage = enabled.some(function (converter) {
      return converter.is("/photo.jpg");
    });

    expect(canConvertImage).toBe(false);
  });
});
