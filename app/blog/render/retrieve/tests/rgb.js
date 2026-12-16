describe("rgb", function () {
  const rgb = require("blog/render/retrieve/rgb");
  const mustache = require("mustache");

  global.test.blog();

  beforeEach(function () {
    this.request = {
      protocol: "http",
      get: function () {
        return "example.com";
      },
    };
  });

  it("turns hex colors into an rgb string", async function () {
    let result;
    const template = "{{#rgb}}#000{{/rgb}}";

    const lambda = await rgb(this.request, {});
    result = mustache.render(template, { rgb: lambda });
    expect(result).toEqual("0, 0, 0");
  });

  it("turns rgba colors into an rgb string", async function () {
    let result;
    const template = "{{#rgb}}rgba(2,3,4,0.5){{/rgb}}";

    const lambda = await rgb(this.request, {});
    result = mustache.render(template, { rgb: lambda });
    expect(result).toEqual("2, 3, 4");
  });
});
