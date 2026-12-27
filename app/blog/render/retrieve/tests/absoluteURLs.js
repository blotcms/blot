describe("absolute_urls", function () {
  const absolute_urls = require("../absolute_urls");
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
    const html = '<a href="/foo"></a>';
    const template = "{{#absolute_urls}}" + html + "{{/absolute_urls}}";

    const lambda = await absolute_urls(this.request, {});
    const result = mustache.render(template, { absolute_urls: lambda });
    expect(result).toEqual('<a href="http://example.com/foo"></a>');
  });

  it("replaces relative image sources with absolute sources", async function () {
    const html = '<img src="/bar.jpg">';
    const template = "{{#absolute_urls}}" + html + "{{/absolute_urls}}";

    const lambda = await absolute_urls(this.request, {});
    const result = mustache.render(template, { absolute_urls: lambda });
    expect(result).toEqual('<img src="http://example.com/bar.jpg">');
  });

  it("leaves fully qualified links and images as-is", async function () {
    const html =
      '<a href="http://example.com/foo"><img src="http://example.com/bar.jpg"></a>';
    const template = "{{#absolute_urls}}" + html + "{{/absolute_urls}}";

    const lambda = await absolute_urls(this.request, {});
    const result = mustache.render(template, { absolute_urls: lambda });
    expect(result).toEqual(html);
  });

  it("leaves protocol-relative URLs, which point at another site", async function () {
    const html = '<a href="//other.com/a"><img src="//other.com/a.jpg"></a>';
    const lambda = await absolute_urls(this.request, {});

    expect(
      mustache.render("{{#absolute_urls}}" + html + "{{/absolute_urls}}", {
        absolute_urls: lambda,
      })
    ).toEqual(html);
  });

  it("replaces relative URLs in srcset", async function () {
    const lambda = await absolute_urls(this.request, {});

    expect(
      mustache.render(
        '{{#absolute_urls}}<img srcset="/a.jpg 1x,/b,c.jpg 2x, //o.com/d.jpg 3x">{{/absolute_urls}}',
        { absolute_urls: lambda }
      )
    ).toEqual(
      '<img srcset="http://example.com/a.jpg 1x,http://example.com/b,c.jpg 2x, //o.com/d.jpg 3x">'
    );
  });
});
