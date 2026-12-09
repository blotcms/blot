describe("LinkedIn importer", function () {
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const linkedin = require("../index");
  const fakeFetch = require("../../../helper/tests/fake_fetch");
  const { rejection, dated } = fakeFetch;
  const zip = require("../../../helper/tests/zip");

  // The page LinkedIn's export has for each article
  function page({ title, canonical, created, published, body }) {
    return `<html><head><meta charset="UTF-8"><title>${title}</title></head><body><h1><a href="${canonical || ""}">${title}</a></h1><p class="created">Created on ${created}</p>${published ? `<p class="published">Published on ${published}</p>` : ""}${body}</body></html>`;
  }

  it("reads what an article's file name says", function () {
    expect(
      linkedin.fromName(
        "Articles/Articles/2024-06-22 10:12:21.0-My article.html"
      )
    ).toEqual({ created: "2024-06-22 10:12:21", title: "My article" });
    expect(linkedin.fromName("Articles/Articles/Old one.html")).toEqual({
      title: "Old one",
    });
    expect(
      linkedin.permalink(
        "https://www.linkedin.com/pulse/my-article-ada-1a2b3c/"
      )
    ).toBe("/my-article-ada-1a2b3c");
    expect(linkedin.permalink("https://evil.example/pulse/x")).toBeUndefined();
  });

  describe("import", function () {
    let directory, source, output;

    beforeEach(async function () {
      fakeFetch();
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "linkedin-import-"));
      source = path.join(directory, "linkedin-export.zip");
      output = path.join(directory, "output");
    });

    afterEach(async function () {
      await fs.remove(directory);
    });

    it("writes articles and drafts, and never opens the rest of the export", async function () {
      await zip(source, {
        "Connections.csv": "First Name,Last Name\nGrace,Hopper",
        "messages.csv": "CONVERSATION ID,CONTENT\n1,private",
        "Articles/Articles/2024-06-22 10:12:21.0-My article.html": page({
          title: "My article",
          canonical: "https://www.linkedin.com/pulse/my-article-ada-1a2b3c/",
          created: "2024-06-22 10:12",
          published: "2024-06-23 08:00",
          body: '<img src="https://media.licdn.com/dms/image/cover.jpg"><p>It begins &amp; ends.</p><h2>Part two</h2><p>More.</p>',
        }),
        "Articles/Articles/2024-07-01 09:00:00.0-Later.html": page({
          title: "Later",
          created: "2024-07-01 09:00",
          body: "<p>Not yet.</p>",
        }),
        "Articles/Articles/2024-07-02 09:00:00.0-Empty.html": page({
          title: "Empty",
          created: "2024-07-02 09:00",
          body: "",
        }),
      });

      const result = await linkedin(source, output, () => {});
      expect(result.imported).toBe(2);

      const article = await fs.readFile(
        dated(output, "2024-06-23T08:00:00.000Z", "My-article").file,
        "utf8"
      );
      expect(article).toContain(
        dated(output, "2024-06-23T08:00:00.000Z", "").date
      );
      expect(article).toContain("Link: /my-article-ada-1a2b3c");
      expect(article).toContain("# My article");
      expect(article).toContain("It begins & ends.");
      expect(article).toContain("Part two\n--------");
      expect(article).toContain(
        "![](https://media.licdn.com/dms/image/cover.jpg)"
      );
      expect(article).not.toContain("Created on");
      expect(article).not.toContain("Published on");
      expect(article.match(/My article/g).length).toBe(1);

      const draft = await fs.readFile(
        path.join(output, "Drafts", "Later.txt"),
        "utf8"
      );
      expect(draft).toContain("Not yet.");
    });

    it("finds the articles when the export sits in a folder", async function () {
      await zip(source, {
        "Basic_LinkedInDataExport/Articles/Articles/2024-06-22 10:12:21.0-One.html":
          page({
            title: "One",
            created: "2024-06-22 10:12",
            published: "2024-06-22 10:12",
            body: "<p>Only.</p>",
          }),
      });
      expect((await linkedin(source, output, () => {})).imported).toBe(1);
    });

    it("explains an archive without articles", async function () {
      await zip(source, { "Connections.csv": "First Name\nGrace" });
      const error = await rejection(linkedin(source, output, () => {}));
      expect(error.message).toMatch(/no articles/);
    });
  });
});
