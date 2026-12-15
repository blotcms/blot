describe("import insert_metadata", function () {
  const insertMetadata = require("../insert_metadata");

  it("keeps every value on its own line, whatever the export put in it", async function () {
    const { content } = await insertMetadata({
      content: "Body",
      title: "Two\nlines",
      tags: ["x\nDraft: yes", "y"],
      permalink: "/a\r\nPage: yes",
      summary: "One\n\nTwo",
      metadata: { thumbnail: "https://example.com/a.jpg\nMenu: yes" },
    });
    expect(content).toBe(
      "Tags: x Draft: yes, y\nLink: /a Page: yes\nSummary: One Two\n" +
        "Thumbnail: https://example.com/a.jpg Menu: yes\n\n# Two lines\n\nBody"
    );
  });

  it("says a page is a page, so it stays one outside Pages/", async function () {
    const { content } = await insertMetadata({
      content: "Body",
      title: "About",
      page: true,
      permalink: "/about",
    });
    expect(content).toBe("Link: /about\nPage: yes\n\n# About\n\nBody");
  });

  it("leaves a page's own Page metadata alone", async function () {
    const { content } = await insertMetadata({
      content: "Body",
      page: true,
      metadata: { Page: "yes" },
    });
    expect(content).toBe("Page: yes\n\nBody");
  });

  it("adds nothing for a post", async function () {
    const { content } = await insertMetadata({ content: "Body", page: false });
    expect(content).toBe("\n\nBody");
  });
});
