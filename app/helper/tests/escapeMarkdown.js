describe("escapeMarkdown", function () {
  const escapeMarkdown = require("helper/escapeMarkdown");
  const { marked } = require("marked");

  it("keeps a title from becoming a link in an email", function () {
    const html = marked.parse(
      escapeMarkdown("[Claim your refund](https://evil.example)")
    );

    expect(html).not.toContain("<a");
    expect(html).toContain("[Claim your refund](https://evil.example)");
  });

  it("leaves plain text as it is", function () {
    expect(marked.parse(escapeMarkdown("My site")).trim()).toBe(
      "<p>My site</p>"
    );
  });
});
