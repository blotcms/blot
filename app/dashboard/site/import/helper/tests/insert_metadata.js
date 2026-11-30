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
});
