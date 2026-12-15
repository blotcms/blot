describe("Tumblr export importer", function () {
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const sharp = require("sharp");
  const tumblrExport = require("../index");
  const fakeFetch = require("../../../helper/tests/fake_fetch");
  const { rejection } = fakeFetch;
  const zip = require("../../../helper/tests/zip");
  const walk = require("../../../helper/walk");
  const { Archive } = require("../../../helper/archive");

  async function photo(color) {
    return sharp({
      create: { width: 8, height: 6, channels: 3, background: color },
    })
      .png()
      .toBuffer();
  }

  // A post's page as Tumblr's export has it: the body, then the footer
  function page({ title, body, timestamp, tags = [], head = "" }) {
    return `<html><head><meta charset="utf-8"><link rel="stylesheet" href="../style.css"/>${head}</head><body>
${title ? `<h1>${title}</h1>` : ""}${body}
<div id="footer"><span id="timestamp">${timestamp || ""}</span>${tags.map((tag) => `<span class="tag">${tag}</span>`).join("")}</div>
</body></html>`;
  }

  it("reads the date Tumblr writes", function () {
    expect(tumblrExport.parseTimestamp("June 3rd, 2012 4:12pm")).toBe(
      Date.UTC(2012, 5, 3, 16, 12)
    );
    expect(tumblrExport.parseTimestamp("January 22nd, 2020 12:05am")).toBe(
      Date.UTC(2020, 0, 22, 0, 5)
    );
    expect(tumblrExport.parseTimestamp("")).toBeUndefined();
    expect(tumblrExport.parseTimestamp("sometime")).toBeUndefined();
  });

  it("names an untitled post after its first words", function () {
    expect(
      tumblrExport.nameOf("So sad we can't travel in these times", true)
    ).toBe("So sad we can't travel in");
    expect(tumblrExport.nameOf("", true)).toBe("Photo");
    expect(tumblrExport.nameOf("", false)).toBe("Post");
  });

  describe("import", function () {
    let directory, source, output, red, blue;

    beforeEach(async function () {
      fakeFetch();
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "tumblr-export-"));
      source = path.join(directory, "tumblr-export.zip");
      output = path.join(directory, "output");
      red = await photo("#ff0000");
      blue = await photo("#0000ff");
    });

    afterEach(async function () {
      await fs.remove(directory);
    });

    async function run(...paths) {
      const archives = [];
      try {
        for (const zipPath of paths)
          archives.push(await Archive.open({ path: zipPath }));
        return await tumblrExport(archives, output, () => {});
      } finally {
        archives.forEach((archive) => archive.close());
      }
    }

    const files = () =>
      walk(output)
        .map((file) => path.relative(output, file))
        .sort();

    const read = (name) => fs.readFile(path.join(output, name), "utf8");

    it("writes each post with its title, date, tags, address and local images", async function () {
      await zip(source, {
        "posts/posts_index.html": "<html><a href='html/1.html'>1</a></html>",
        "posts/html/100.html": page({
          title: "Hello <i>there</i>",
          body: '<p>First &amp; <b>foremost</b></p><figure><img src="../../media/100_1.png"></figure><p>Between</p><img src="../../media/100_2.png"><img src="https://example.com/remote.png"><p>[[MORE]]</p>',
          timestamp: "June 3rd, 2012 4:12pm",
          tags: ["cats", "Dogs and cats"],
          head: '<link rel="canonical" href="https://ada.tumblr.com/post/100/hello-there">',
        }),
        "posts/html/101.html": page({
          body: '<p>Just a line of words here for the name of it</p><video poster="../../media/101_p.png"><source src="../../media/101.mp4"></video>',
          timestamp: "June 4th, 2012 9:00am",
        }),
        "posts/html/102.html": page({
          body: '<img src="../../media/102_3.png">',
          timestamp: "June 5th, 2012 9:00am",
        }),
        "posts/html/103.html": page({
          title: "Not posted",
          body: "<p>A draft, with no date</p>",
        }),
        "media/100_1.png": red,
        "media/100_2.png": blue,
        "media/101_p.png": red,
        "media/101.mp4": "video",
        "media/102_1.png": red,
        "media/102_2.png": blue,
        "media/102_3.png": blue,
        "conversations/someone.html": "<p>private</p>",
        "comments.csv": "private",
      });

      const result = await run(source);
      expect(result.imported).toBe(4);

      const written = files();
      expect(written.filter((name) => name.endsWith(".mp4"))).toEqual([]);
      expect(written.some((name) => name.includes("private"))).toBe(false);
      expect(written.filter((name) => name.startsWith("Drafts")).length).toBe(
        1
      );

      const texts = await Promise.all(
        written.filter((name) => /\.txt$/.test(name)).map((name) => read(name))
      );
      const hello = texts.find((text) => text.includes("foremost"));
      expect(hello).toContain("Date: 2012-06-03");
      expect(hello).toContain("Tags: cats, Dogs and cats");
      expect(hello).toContain("Link: /post/100/hello-there");
      expect(hello).toContain("# Hello there");
      // The images stay where the page had them, as the sandbox's copies
      expect(hello.indexOf("![](_100_1.png)")).toBeLessThan(
        hello.indexOf("Between")
      );
      expect(hello.indexOf("Between")).toBeLessThan(
        hello.indexOf("![](_100_2.png)")
      );
      expect(hello).toContain("![](https://example.com/remote.png)");
      expect(hello).not.toContain("MORE");
      expect(hello).not.toContain("media/");

      // The first words name a post without a title; the video and its
      // poster are not imported
      const untitled = texts.find((text) => text.includes("Just a line"));
      expect(untitled).toContain("Link: /post/101");
      expect(untitled).not.toContain("101_p");
      expect(
        written.some((name) => /06-04-just-a-line-of-words/i.test(name))
      ).toBe(true, written.join("\n"));

      // An old photo post's page may not show its photos: all of them lead,
      // in order, but the one the page shows is not repeated
      const old = texts.find((text) => text.includes("102_3"));
      expect(old.match(/102_3/g).length).toBe(1);
      expect(old).toContain("102_1");
      expect(old).toContain("102_2");

      const image = written.find((name) => name.endsWith("_100_1.png"));
      expect((await sharp(path.join(output, image)).metadata()).format).toBe(
        "png"
      );
    });

    it("removes an image the export lacks and finds posts in the older folder and in later zips", async function () {
      await zip(source, {
        "posts/200.html": page({
          title: "Old layout",
          body: '<p>Words</p><img src="../media/200.png"><img src="../media/200_missing.png">',
          timestamp: "March 1st, 2014 1:00pm",
        }),
        "media/200.png": red,
      });
      const second = path.join(directory, "second.zip");
      await zip(second, {
        "posts/html/201.html": page({
          title: "In the second zip",
          body: '<img src="../../media/201.png">',
          timestamp: "March 2nd, 2014 1:00pm",
        }),
        "media/201.png": blue,
      });

      const result = await run(source, second);
      expect(result.imported).toBe(2);

      const text = await Promise.all(
        files()
          .filter((name) => /\.txt$/.test(name))
          .map((name) => read(name))
      );
      const old = text.find((body) => body.includes("Old layout"));
      expect(old).toContain("![](_200.png)");
      expect(old).not.toContain("missing");
      expect(text.some((body) => body.includes("![](_201.png)"))).toBe(true);
    });

    it("explains an archive without posts", async function () {
      await zip(source, { "conversations/a.html": "private" });
      const error = await rejection(run(source));
      expect(error.message).toMatch(/no posts/);
    });
  });
});
