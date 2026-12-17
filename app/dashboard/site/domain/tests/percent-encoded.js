// tldts 7 decodes percent-escapes in a hostname (exa%6dple.com is
// example.com), where tldts 6 found no hostname at all. The domain form
// (../index.js) saves parse(input).hostname through Blog.set, which validates
// it, so an escaped name must meet the same checks as the name typed plainly.
describe("custom domain with percent-escapes", function () {
  const { parse } = require("tldts");
  const config = require("../../../../config");
  const validateDomain = require("../../../../models/blog/validate/domain");

  it("reads an escaped name as the name it spells", function () {
    expect(parse("exa%6dple.com").hostname).toBe("example.com");
  });

  it("refuses a Blot subdomain spelled with escaped dots", async function () {
    const escaped = ("escaped." + config.host).replace(/\./g, "%2e");
    const { hostname } = parse(escaped);

    expect(hostname).toBe("escaped." + config.host);
    await expectAsync(validateDomain("blog_test", hostname)).toBeRejectedWith(
      "Do not enter a Blot subdomain. This is for custom domains only."
    );
  });
});
