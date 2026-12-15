describe("Movable Type importer", function () {
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const movableType = require("../index");
  const fakeFetch = require("../../../helper/tests/fake_fetch");
  const { rejection } = fakeFetch;
  const zip = require("../../../helper/tests/zip");

  const EXPORT = [
    "AUTHOR: ada",
    "TITLE: Hello world",
    "BASENAME: hello_world",
    "STATUS: Publish",
    "ALLOW COMMENTS: 1",
    "CONVERT BREAKS: __default__",
    "PRIMARY CATEGORY: News",
    "CATEGORY: News",
    "CATEGORY: Life",
    'TAGS: first,"two words",@private',
    "DATE: 11/13/2008 02:16:10 PM",
    "-----",
    "BODY:",
    "First paragraph,",
    "same paragraph.",
    "",
    "Second with <b>bold</b> and ![x](y).",
    "-----",
    "EXTENDED BODY:",
    '<img src="https://example.com/a.jpg">',
    "-----",
    "EXCERPT:",
    "A short",
    "summary",
    "-----",
    "KEYWORDS:",
    "one, two",
    "-----",
    "COMMENT:",
    "AUTHOR: Someone",
    "DATE: 11/13/2008 03:04:07 PM",
    "A comment that must not appear",
    "-----",
    "PING:",
    "TITLE: A ping",
    "-----",
    "--------",
    "TITLE: Later",
    "STATUS: Draft",
    "CONVERT BREAKS: 0",
    "DATE: 01/02/2009 12:05:00 AM",
    "-----",
    "BODY:",
    "<p>Not yet.</p>",
    "-----\t",
    "-----",
    "--------",
    "TITLE: Marked down",
    "BASENAME: marked_down",
    "CONVERT BREAKS: markdown",
    "DATE: 03/04/2010 09:30:00",
    "-----",
    "BODY:",
    "Some *emphasis* here.",
    "-----",
    "--------",
    "",
  ].join("\n");

  describe("parsing", function () {
    it("reads dates, tags and sections", function () {
      const items = movableType.parse(EXPORT);
      expect(items.length).toBe(3);
      expect(items[0].fields.CATEGORY).toEqual(["News", "Life"]);
      expect(items[0].sections.EXCERPT).toBe("A short\nsummary");
      expect(items[0].sections.BODY).not.toContain("comment");
      expect(items[1].sections.BODY).toBe("<p>Not yet.</p>\n-----");

      const date = new Date(movableType.parseDate("11/13/2008 02:16:10 PM"));
      expect([date.getFullYear(), date.getMonth(), date.getDate()]).toEqual([
        2008, 10, 13,
      ]);
      expect(date.getHours()).toBe(14);
      expect(
        new Date(movableType.parseDate("01/02/2009 12:05:00 AM")).getHours()
      ).toBe(0);
      expect(
        new Date(movableType.parseDate("03/04/2010 21:30:00")).getHours()
      ).toBe(21);
      expect(movableType.parseTags('a, "b c", @d,e')).toEqual([
        "a",
        "b c",
        "e",
      ]);
    });

    it("converts line breaks only when the entry asks", function () {
      expect(movableType.toHTML("a\nb\n\n<ul><li>c</li></ul>", "1")).toBe(
        "<p>a<br>\nb</p>\n\n<ul><li>c</li></ul>"
      );
      expect(movableType.toHTML("a\nb", "0")).toBe("a\nb");
      expect(movableType.toHTML("a\nb", "richtext")).toBe("a\nb");
      expect(movableType.toHTML("*a*", "markdown_with_smartypants")).toContain(
        "<em>a</em>"
      );
    });

    it("names an entry with no title or basename after its first words", function () {
      const entry = movableType.toEntry({
        fields: {},
        sections: { BODY: "<p>Words &amp; more words go here and there</p>" },
      });
      expect(entry.slug).toBe("Words more words go here and");
    });
  });

  describe("import", function () {
    let directory, source, output;

    beforeEach(async function () {
      fakeFetch();
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "mt-import-"));
      source = path.join(directory, "export.txt");
      output = path.join(directory, "output");
    });

    afterEach(async function () {
      await fs.remove(directory);
    });

    async function check() {
      const result = await movableType(source, output, () => {});
      expect(result.imported).toBe(3);

      const files = require("../../../helper/walk")(output)
        .map((file) => path.relative(output, file))
        .sort();
      expect(files).toEqual([
        "2008/11-13-hello_world.txt",
        "2010/03-04-marked_down.txt",
        "Drafts/Later.txt",
      ]);

      const post = await fs.readFile(
        path.join(output, "2008/11-13-hello_world.txt"),
        "utf8"
      );
      expect(post).toContain("Date: 2008-11-13");
      expect(post).toContain("Tags: News, Life, first, two words");
      expect(post).not.toContain("private");
      expect(post).toContain("Summary: A short summary");
      expect(post).toContain("# Hello world");
      expect(post).toContain("First paragraph,  \nsame paragraph.");
      expect(post).toContain("![](https://example.com/a.jpg)");
      expect(post).not.toContain("comment");
      expect(post).not.toContain("Link:");

      expect(
        await fs.readFile(path.join(output, "Drafts/Later.txt"), "utf8")
      ).toContain("Not yet.");
      expect(
        await fs.readFile(
          path.join(output, "2010/03-04-marked_down.txt"),
          "utf8"
        )
      ).toContain("Some *emphasis* here.");
    }

    it("writes posts, drafts and tags from a .txt file", async function () {
      await fs.outputFile(source, EXPORT);
      await check();
    });

    it("reads the .txt inside a zip", async function () {
      await zip(source, {
        "blog/export.txt": EXPORT,
        "__MACOSX/._export.txt": "x",
      });
      await check();
    });

    it("explains a file that is not an export", async function () {
      await fs.outputFile(source, "just some words\n");
      const error = await rejection(movableType(source, output, () => {}));
      expect(error.message).toMatch(/No entries found/);
    });
  });
});
