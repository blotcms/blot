describe("Goodreads importer", function () {
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const goodreads = require("../index");
  const parseCSV = require("../../../helper/csv");
  const fakeFetch = require("../../../helper/tests/fake_fetch");
  const { rejection } = fakeFetch;

  const HEADER =
    "Book Id,Title,Author,ISBN,ISBN13,My Rating,Date Read,Date Added,Bookshelves,Exclusive Shelf,My Review,Private Notes";

  function row(fields) {
    const row = Object.assign(
      {
        "Book Id": "1",
        Title: "Middlemarch",
        Author: "George Eliot",
        ISBN: '="0141439548"',
        ISBN13: '="9780141439549"',
        "My Rating": "4",
        "Date Read": "2024/02/14",
        "Date Added": "2024/01/03",
        Bookshelves: "favorites, victorian",
        "Exclusive Shelf": "read",
        "My Review": "Long.",
        "Private Notes": "",
      },
      fields
    );
    return HEADER.split(",")
      .map((name) => '"' + row[name].replace(/"/g, '""') + '"')
      .join(",");
  }

  const one = (fields) => parseCSV(HEADER + "\n" + row(fields))[0];

  describe("isbn", function () {
    it("unwraps the spreadsheet formula", function () {
      expect(goodreads.isbn('="0143039946"')).toBe("0143039946");
      expect(goodreads.isbn('="9780143039945"')).toBe("9780143039945");
      expect(goodreads.isbn('="055356997x"')).toBe("055356997X");
      expect(goodreads.isbn('=""')).toBe("");
      expect(goodreads.isbn("")).toBe("");
    });
  });

  describe("reviewHTML", function () {
    it("turns <br/> into line breaks and paragraphs", function () {
      expect(
        goodreads.reviewHTML("One<br/>two<br/><br/>Three<br />\n<br />Four")
      ).toBe("<p>One<br>\ntwo</p>\n<p>Three</p>\n<p>Four</p>");
      expect(goodreads.reviewHTML("A\r\n\r\nB")).toBe("<p>A</p>\n<p>B</p>");
    });

    it("keeps inline tags and entities, and Markdown as written", function () {
      expect(
        goodreads.reviewHTML(
          'Great <i>book</i>, &quot;really&quot; *great*<br/><a href="https://example.com/?a=1&amp;b=2">more</a>'
        )
      ).toBe(
        '<p>Great <i>book</i>, &quot;really&quot; \\*great\\*<br>\n<a href="https://example.com/?a=1&amp;b=2">more</a></p>'
      );
    });

    it("sets a blockquote apart", function () {
      expect(
        goodreads.reviewHTML(
          "Before<br/><br/><blockquote>Said</blockquote>After"
        )
      ).toBe(
        "<p>Before</p>\n<blockquote>\n<p>Said</p>\n</blockquote>\n<p>After</p>"
      );
    });

    it("keeps the paragraphs and line breaks inside a blockquote", function () {
      expect(
        goodreads.reviewHTML(
          "<blockquote>One<br/>two<br/><br/>Three</blockquote>After"
        )
      ).toBe(
        "<blockquote>\n<p>One<br>\ntwo</p>\n<p>Three</p>\n</blockquote>\n<p>After</p>"
      );
    });
  });

  describe("entry", function () {
    it("builds a post from a row", function () {
      const post = goodreads.entry(
        one({ "My Review": "Slow.<br/><br/>Worth it." })
      );
      expect(post.title).toBe("Middlemarch by George Eliot");
      expect(post.tags).toEqual(["favorites", "victorian"]);
      expect(new Date(post.dateStamp).toISOString()).toBe(
        "2024-02-14T12:00:00.000Z"
      );
      expect(post.metadata).toEqual({
        rating: "4",
        ISBN: "0141439548",
        ISBN13: "9780141439549",
      });
      expect(post.html).toBe("<p>★★★★</p>\n<p>Slow.</p>\n<p>Worth it.</p>");
    });

    it("dates a book by when it was added if it has no day read, and leaves out what is empty", function () {
      const post = goodreads.entry(
        one({
          "Date Read": "",
          "My Rating": "0",
          ISBN: '=""',
          ISBN13: '=""',
          Bookshelves: "",
        })
      );
      expect(new Date(post.dateStamp).toISOString()).toBe(
        "2024-01-03T12:00:00.000Z"
      );
      expect(post.metadata).toEqual({});
      expect(post.tags).toEqual([]);
      expect(post.html).toBe("<p>Long.</p>");
    });

    it("skips a book with no review, and never reads the private notes", function () {
      expect(goodreads.entry(one({ "My Review": "" }))).toBe(null);
      expect(goodreads.entry(one({ "My Review": "<br/><br/>" }))).toBe(null);
      const post = goodreads.entry(one({ "Private Notes": "secret" }));
      expect(JSON.stringify(post)).not.toContain("secret");
    });

    it("reads the older column names", function () {
      const [record] = parseCSV(
        'Id,Name,Author,My Rating,Date Added,My Review\n7,Emma,Jane Austen,5,2020/05/06,"Fine."'
      );
      expect(goodreads.entry(record).title).toBe("Emma by Jane Austen");
    });
  });

  describe("import", function () {
    let directory, output;

    beforeEach(async function () {
      fakeFetch();
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "goodreads-"));
      output = path.join(directory, "output");
    });

    afterEach(async function () {
      await fs.remove(directory);
    });

    async function written() {
      return require("../../../helper/walk")(output).map((file) =>
        path.relative(output, file)
      );
    }

    it("imports the books that have a review", async function () {
      const source = path.join(directory, "goodreads_library_export.csv");
      await fs.outputFile(
        source,
        HEADER +
          "\n" +
          row({ "My Review": "Slow<br/><br/>*Worth* it &amp; <i>more</i>" }) +
          "\n" +
          row({ Title: "Emma", "Book Id": "2", "My Review": "" }) +
          "\n"
      );

      const result = await goodreads(source, output, () => {});
      expect(result.imported).toBe(1);

      const files = await written();
      expect(files).toEqual(["2024/02-14-Middlemarch-by-George-Eliot.txt"]);
      const post = await fs.readFile(path.join(output, files[0]), "utf8");
      expect(post).toContain("Date: 2024-02-14");
      expect(post).toContain("Tags: favorites, victorian");
      expect(post).toContain("Rating: 4");
      expect(post).toContain("ISBN: 0141439548");
      expect(post).toContain("ISBN13: 9780141439549");
      expect(post).toContain("# Middlemarch by George Eliot");
      expect(post).toContain("★★★★");
      expect(post).toContain("Slow\n\n\\*Worth\\* it & *more*");
    });

    it("explains a file with no reviews, or that isn't Goodreads'", async function () {
      const none = path.join(directory, "none.csv");
      await fs.outputFile(none, HEADER + "\n" + row({ "My Review": "" }));
      const empty = await rejection(goodreads(none, output, () => {}));
      expect(empty.message).toMatch(/No reviews found/);

      const other = path.join(directory, "other.csv");
      await fs.outputFile(other, "Date,Name,Year\n2024-01-01,Heat,1995\n");
      const wrong = await rejection(goodreads(other, output, () => {}));
      expect(wrong.message).toMatch(/goodreads_library_export\.csv/);
    });
  });
});
