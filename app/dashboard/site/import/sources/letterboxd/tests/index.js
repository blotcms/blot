describe("Letterboxd importer", function () {
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const letterboxd = require("../index");
  const fakeFetch = require("../../../helper/tests/fake_fetch");
  const { rejection } = fakeFetch;
  const zip = require("../../../helper/tests/zip");

  const HEADER =
    "Date,Name,Year,Letterboxd URI,Rating,Rewatch,Review,Tags,Watched Date";

  function row(fields) {
    const row = Object.assign(
      {
        Date: "2024-01-07",
        Name: "Fallen Leaves",
        Year: "2023",
        "Letterboxd URI": "https://boxd.it/5wluaZ",
        Rating: "4",
        Rewatch: "",
        Review: "Lovely.",
        Tags: "",
        "Watched Date": "2024-01-06",
      },
      fields
    );
    return HEADER.split(",")
      .map((name) => '"' + row[name].replace(/"/g, '""') + '"')
      .join(",");
  }

  describe("stars", function () {
    it("draws whole and half stars", function () {
      expect(letterboxd.stars(4.5)).toBe("★★★★½");
      expect(letterboxd.stars(5)).toBe("★★★★★");
      expect(letterboxd.stars(0.5)).toBe("½");
      expect(letterboxd.stars(NaN)).toBe("");
      expect(letterboxd.stars(0)).toBe("");
    });
  });

  describe("reviewHTML", function () {
    it("makes paragraphs of an older review, keeping its inline tags", function () {
      expect(
        letterboxd.reviewHTML(
          'Big <i>Dan</i>.\nNext line\r\n\r\n<b>Bad</b> &amp; <a href="https://example.com/?a=1&amp;b=2" rel="nofollow">good</a>'
        )
      ).toBe(
        '<p>Big <i>Dan</i>.<br>\nNext line</p>\n<p><b>Bad</b> &amp; <a href="https://example.com/?a=1&amp;b=2" rel="nofollow">good</a></p>'
      );
    });

    it("leaves a review that is in paragraphs as it is", function () {
      const html =
        "<p>One &quot;two&quot;</p>\n<blockquote><p>Quoted</p>\n</blockquote>\n<p>Three</p>";
      expect(letterboxd.reviewHTML(html)).toBe(html);
    });

    it("sets a blockquote apart from the text around it", function () {
      expect(
        letterboxd.reviewHTML("Before\n\n<blockquote>Said</blockquote>After")
      ).toBe(
        "<p>Before</p>\n<blockquote>\n<p>Said</p>\n</blockquote>\n<p>After</p>"
      );
    });

    it("keeps the paragraphs and line breaks inside a blockquote", function () {
      expect(
        letterboxd.reviewHTML("<blockquote>One\ntwo\n\nThree</blockquote>After")
      ).toBe(
        "<blockquote>\n<p>One<br>\ntwo</p>\n<p>Three</p>\n</blockquote>\n<p>After</p>"
      );
    });

    it("keeps Markdown and entities in the text as written", function () {
      expect(
        letterboxd.reviewHTML(
          "*Best* of 2024 &#39;ever&#39; <3 a_b\n# not a heading"
        )
      ).toBe(
        "<p>\\*Best\\* of 2024 &#39;ever&#39; \\&lt;3 a_b<br>\n\\# not a heading</p>"
      );
    });
  });

  describe("entry", function () {
    it("builds a post from a row", function () {
      const [record] = require("../../../helper/csv")(
        HEADER +
          "\n" +
          row({
            Name: "Paris, Texas",
            Year: "1984",
            Rating: "4.5",
            Tags: "road movie, desert",
            Review: "Wim\n\nWenders",
          })
      );
      const post = letterboxd.entry(record);
      expect(post.title).toBe("Paris, Texas (1984)");
      expect(post.tags).toEqual(["road movie", "desert"]);
      expect(new Date(post.dateStamp).toISOString()).toBe(
        "2024-01-06T12:00:00.000Z"
      );
      expect(post.metadata).toEqual({
        rating: "4.5",
        letterboxd: "https://boxd.it/5wluaZ",
      });
      expect(post.html).toBe(
        '<p>★★★★½</p>\n<p>Wim</p>\n<p>Wenders</p>\n<p><a href="https://boxd.it/5wluaZ">On Letterboxd</a></p>'
      );
    });

    it("uses the day of the review when no day was watched, and skips an empty review", function () {
      const [dated, empty] = require("../../../helper/csv")(
        HEADER +
          "\n" +
          row({ "Watched Date": "", Rating: "" }) +
          "\n" +
          row({ Review: "  " })
      );
      const post = letterboxd.entry(dated);
      expect(new Date(post.dateStamp).toISOString()).toBe(
        "2024-01-07T12:00:00.000Z"
      );
      expect(post.metadata.rating).toBeUndefined();
      expect(post.html).not.toContain("★");
      expect(letterboxd.entry(empty)).toBe(null);
    });
  });

  describe("import", function () {
    let directory, output;

    beforeEach(async function () {
      fakeFetch();
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "letterboxd-"));
      output = path.join(directory, "output");
    });

    afterEach(async function () {
      await fs.remove(directory);
    });

    const reviews =
      HEADER +
      "\n" +
      row({
        Name: "Paris, Texas",
        Year: "1984",
        Rating: "4.5",
        Review: "Wim\n\n<i>Wenders</i> &amp; *Shepard*",
      }) +
      "\n" +
      row({ Name: "Heat", Year: "1995", Review: "" });

    async function written() {
      return require("../../../helper/walk")(output).map((file) =>
        path.relative(output, file)
      );
    }

    it("imports the reviews in a zip, and not the films without one", async function () {
      const source = path.join(directory, "letterboxd.zip");
      await zip(source, {
        "reviews.csv": reviews,
        "diary.csv": "not read",
        "ratings.csv": "not read",
      });

      const result = await letterboxd(source, output, () => {});
      expect(result.imported).toBe(1);

      const files = await written();
      expect(files).toEqual(["2024/01-06-Paris-Texas-(1984).txt"]);
      const post = await fs.readFile(path.join(output, files[0]), "utf8");
      expect(post).toContain("Date: 2024-01-06");
      expect(post).toContain("Rating: 4.5");
      expect(post).toContain("Letterboxd: https://boxd.it/5wluaZ");
      expect(post).not.toContain("Link:");
      expect(post).toContain("# Paris, Texas (1984)");
      expect(post).toContain("★★★★½");
      expect(post).toContain("*Wenders* & \\*Shepard\\*");
      expect(post).toContain("[On Letterboxd](https://boxd.it/5wluaZ)");
    });

    it("imports reviews.csv on its own, or from a folder in a zip", async function () {
      const plain = path.join(directory, "reviews.csv");
      await fs.outputFile(plain, reviews);
      expect((await letterboxd(plain, output, () => {})).imported).toBe(1);

      const folder = path.join(directory, "folder.zip");
      await zip(folder, { "letterboxd-export/reviews.csv": reviews });
      expect((await letterboxd(folder, output, () => {})).imported).toBe(1);
    });

    it("explains an upload with no reviews", async function () {
      const source = path.join(directory, "empty.zip");
      await zip(source, { "diary.csv": "Date,Name\n" });
      const missing = await rejection(letterboxd(source, output, () => {}));
      expect(missing.message).toMatch(/no reviews\.csv/);

      const none = path.join(directory, "reviews.csv");
      await fs.outputFile(none, HEADER + "\n" + row({ Review: "" }));
      const empty = await rejection(letterboxd(none, output, () => {}));
      expect(empty.message).toMatch(/No reviews found/);

      const other = path.join(directory, "other.csv");
      await fs.outputFile(other, "Date,Name,Year\n2024-01-01,Heat,1995\n");
      const wrong = await rejection(letterboxd(other, output, () => {}));
      expect(wrong.message).toMatch(/reviews\.csv/);
    });
  });
});
