describe("absolute_urls", function () {
  const absolute_urls = require("blog/render/retrieve/absolute_urls");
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
    const template = "{{#absolute_urls}}" + html + "{{/absolute_urls}}";

    const lambda = await absolute_urls(this.request, {});
    result = mustache.render(template, { absolute_urls: lambda });
    expect(result).toEqual('<a href="http://example.com/foo"></a>');
  });

  it("replaces relative image sources with absolute sources", async function () {
    let result;
    const html = '<img src="/bar.jpg">';
    const template = "{{#absolute_urls}}" + html + "{{/absolute_urls}}";

    const lambda = await absolute_urls(this.request, {});
    result = mustache.render(template, { absolute_urls: lambda });
    expect(result).toEqual('<img src="http://example.com/bar.jpg">');
  });

  it("leaves fully qualified links and images as-is", async function () {
    let result;
    const html =
      '<a href="http://example.com/foo"><img src="http://example.com/bar.jpg"></a>';
    const template = "{{#absolute_urls}}" + html + "{{/absolute_urls}}";

    const lambda = await absolute_urls(this.request, {});
    result = mustache.render(template, { absolute_urls: lambda });
    expect(result).toEqual(html);
  });
});
