describe("feed importer", function () {
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const feed = require("../index");
  const fakeFetch = require("../../../helper/tests/fake_fetch");
  const { rejection, dated } = fakeFetch;
  const zip = require("../../../helper/tests/zip");

  const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel><title>Bread notes</title><link>https://bread.example/</link>
<item><title>Rye &amp; time</title><link>https://bread.example/2024/rye-and-time/</link>
<pubDate>Tue, 02 Jan 2024 10:00:00 GMT</pubDate><category>Rye</category><category><![CDATA[Slow]]></category>
<description>A short summary</description>
<content:encoded><![CDATA[<p>Rye wants <em>time</em>. <img src="https://bread.example/rye.jpg"></p>]]></content:encoded></item>
<item><title>Elsewhere</title><link>https://other.example/post</link><pubDate>Mon, 01 Jan 2024 10:00:00 GMT</pubDate><description><![CDATA[<p>Only a description.</p>]]></description></item>
<item><title>No body</title><link>https://bread.example/empty/</link></item>
</channel></rss>`;

  const ATOM = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom site</title><link href="https://atom.example/"/>
<entry><title>An entry</title><link rel="alternate" href="https://atom.example/posts/an-entry.html"/>
<published>2023-05-06T07:08:09Z</published><updated>2023-06-01T00:00:00Z</updated><category term="notes"/>
<content type="html">&lt;p&gt;Hello &lt;b&gt;Atom&lt;/b&gt;&lt;/p&gt;</content></entry>
<entry><title>Plain</title><link href="https://atom.example/plain"/><published>2023-05-07T07:08:09Z</published>
<content type="text">One &lt;tag&gt;

Two</content></entry></feed>`;

  // Micro.blog: posts without titles, named after their address
  const JSON_FEED = JSON.stringify({
    version: "https://jsonfeed.org/version/1",
    title: "Ada",
    home_page_url: "https://ada.micro.blog/",
    items: [
      {
        id: "https://ada.micro.blog/2024/11/30/morning.html",
        url: "https://ada.micro.blog/2024/11/30/morning.html",
        content_html: "<p>Morning walk.</p>",
        date_published: "2024-11-30T08:00:00+00:00",
      },
      { id: "2", content_text: "Plain text\n\nin two parts", tags: ["a", "a"] },
    ],
  });

  it("reads RSS, keeping the site's own paths and the categories as tags", async function () {
    const { title, entries } = await feed.parse(RSS);
    expect(title).toBe("Bread notes");
    expect(entries.length).toBe(2);
    expect(entries[0]).toEqual(
      jasmine.objectContaining({
        title: "Rye & time",
        slug: "rye-and-time",
        permalink: "/2024/rye-and-time/",
        tags: ["Rye", "Slow"],
        summary: "A short summary",
        dateStamp: Date.parse("2024-01-02T10:00:00Z"),
      })
    );
    expect(entries[0].html).toContain("<em>time</em>");
    // A post on another site keeps no path; a description alone is the body
    expect(entries[1].permalink).toBeUndefined();
    expect(entries[1].html).toBe("<p>Only a description.</p>");
    expect(entries[1].summary).toBe("");
  });

  it("reads Atom", async function () {
    const { entries } = await feed.parse(ATOM);
    expect(entries[0]).toEqual(
      jasmine.objectContaining({
        title: "An entry",
        permalink: "/posts/an-entry.html",
        slug: "an-entry",
        tags: ["notes"],
        html: "<p>Hello <b>Atom</b></p>",
        dateStamp: Date.parse("2023-05-06T07:08:09Z"),
        updated: Date.parse("2023-06-01T00:00:00Z"),
      })
    );
    expect(entries[1].html).toBe("<p>One &lt;tag&gt;</p>\n<p>Two</p>");
  });

  it("reads JSON Feed", async function () {
    const { entries } = await feed.parse(JSON_FEED);
    expect(entries[0]).toEqual(
      jasmine.objectContaining({
        title: "",
        slug: "morning",
        permalink: "/2024/11/30/morning.html",
      })
    );
    expect(entries[1].html).toBe("<p>Plain text</p>\n<p>in two parts</p>");
    expect(entries[1].tags).toEqual(["a"]);
  });

  it("refuses what isn't a feed", async function () {
    for (const source of ["<html><body>hi</body></html>", "{}", "nonsense"])
      expect((await rejection(feed.parse(source))).message).toMatch(
        /isn't an RSS, Atom or JSON feed/
      );
  });

  it("parses the feed in the sandbox, never in Node", async function () {
    const sandbox = require("../../../../../../sandbox");
    spyOn(sandbox, "run").and.callThrough();
    await feed.parse(RSS);
    expect(sandbox.run).toHaveBeenCalledWith(
      "parse-html",
      { op: "feed" },
      jasmine.any(Buffer)
    );
  });

  it("reads the awkward parts of real feeds", async function () {
    const { entries } =
      await feed.parse(`<rss><channel><link>https://ex.example/</link>
<item><title>Slashes</title><link>https://ex.example//</link><description>a</description></item>
<item><title>Opaque guid</title><guid isPermaLink="false">abc-123</guid><description>b</description></item>
<item><title>Tom &amp;#038; Jerry</title><guid>https://ex.example/tom/</guid><pubDate>Tue, 02 Jul 2024 10:00:00 CEST</pubDate><description>c</description></item>
<item><title>Tags</title><category>x
Draft: yes</category><description>d</description><__proto__><polluted>1</polluted></__proto__></item>
</channel></rss>`);
    expect(entries[0].slug).toBeUndefined();
    expect(entries[1].permalink).toBeUndefined();
    expect(entries[1].link).toBeUndefined();
    expect(entries[2].title).toBe("Tom & Jerry");
    expect(entries[2].permalink).toBe("/tom/");
    expect(entries[2].dateStamp).toBe(Date.parse("2024-07-02T10:00:00Z"));
    expect(entries[3].tags).toEqual(["x Draft: yes"]);
    expect({}.polluted).toBeUndefined();
  });

  it("decodes addresses, so names aren't encoded again on the next import", async function () {
    const { entries } =
      await feed.parse(`<rss><channel><link>https://ex.example/</link>
<item><title>Café</title><link>https://ex.example/caf%C3%A9-nfd</link><description>a</description></item>
<item><title>Again</title><link>https://ex.example/a%20b%253a</link><description>b</description></item>
<item><title>Odd</title><link>https://ex.example/x%2Fy/new%0Aline/bad%E0</link><description>c</description></item>
<item><title>Delimiters</title><link>https://ex.example/a%3Fb%23c%5Cd</link><description>d</description></item>
</channel></rss>`);
    expect(entries[0].permalink).toBe("/café-nfd");
    expect(entries[0].slug).toBe("café-nfd");
    expect(entries[1].permalink).toBe("/a b%3a");
    expect(entries[2].permalink).toBe("/x%2Fy/new%0Aline/bad%E0");
    expect(entries[3].permalink).toBe("/a%3Fb%23c%5Cd");
  });

  it("refuses a feed with more elements than it can parse", async function () {
    const huge =
      "<rss><channel>" + "<a/>".repeat(200 * 1000 + 1) + "</channel></rss>";
    expect((await rejection(feed.parse(huge))).message).toMatch(/too large/);
  });

  it("parses a feed's address", function () {
    expect(feed.parseFeedURL("bread.example/feed")).toBe(
      "https://bread.example/feed"
    );
    expect(feed.parseFeedURL("")).toBe("");
    expect(() => feed.parseFeedURL("localhost")).toThrow();
  });

  describe("import", function () {
    let directory, output;

    beforeEach(async function () {
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "feed-import-"));
      output = path.join(directory, "output");
    });

    afterEach(async function () {
      await fs.remove(directory);
    });

    it("downloads a feed and writes its posts", async function () {
      fakeFetch({ "https://bread.example/feed": RSS });
      const result = await feed(output, () => {}, {
        feedURL: "https://bread.example/feed",
      });
      expect(result.imported).toBe(2);
      const post = await fs.readFile(
        dated(output, "2024-01-02T10:00:00Z", "rye-and-time").file,
        "utf8"
      );
      expect(post).toContain("Tags: Rye, Slow");
      expect(post).toContain("Link: /2024/rye-and-time/");
      expect(post).toContain("# Rye & time");
      expect(post).toContain("Rye wants *time*.");
    });

    it("explains a feed it couldn't download", async function () {
      fakeFetch();
      const error = await rejection(
        feed(output, () => {}, { feedURL: "https://gone.example/feed" })
      );
      expect(error.message).toMatch(/couldn't download the feed/);
    });

    it("reads the feed in a Micro.blog archive", async function () {
      fakeFetch();
      const archive = path.join(directory, "blog.bar");
      await zip(archive, {
        "feed.json": JSON_FEED,
        "uploads/2024/a.jpg": "jpeg",
      });
      await feed(output, () => {}, { file: archive, archive: true });
      expect(
        await fs.pathExists(
          dated(output, "2024-11-30T08:00:00Z", "morning").file
        )
      ).toBe(true);
    });
  });
});
