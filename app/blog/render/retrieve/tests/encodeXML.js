describe("encode_xml", function () {
  const encode_xml = require("blog/render/retrieve/encode_xml");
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

  it("replaces relative links with absolute URLs", async function () {
    let result;
    const html = '<a href="/foo"></a>';
    const template = "{{#encode_xml}}" + html + "{{/encode_xml}}";

    const lambda = await encode_xml(this.request, {});
    result = mustache.render(template, { encode_xml: lambda });
    expect(result).toEqual('<a href="http://example.com/foo"></a>');
  });

  it("removes invalid characters", async function () {
    let result;
    const html = "& foo &#xFF08;&#x4FBF;&#x5229;";
    const template = "{{#encode_xml}}" + html + "{{/encode_xml}}";

    const lambda = await encode_xml(this.request, {});
    result = mustache.render(template, { encode_xml: lambda });
    expect(result).toEqual("&amp; foo （便利");
  });

  it("removes script tags", async function () {
    let result;
    const html = "<script>alert('foo');</script><p>Hey</p>";
    const template = "{{#encode_xml}}" + html + "{{/encode_xml}}";

    const lambda = await encode_xml(this.request, {});
    result = mustache.render(template, { encode_xml: lambda });
    expect(result).toEqual("<p>Hey</p>");
  });
});
