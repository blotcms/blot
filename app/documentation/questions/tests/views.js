const fs = require("fs");
const path = require("path");
const mustache = require("mustache");
const cheerio = require("cheerio");
const { tagLink, parseTags, cdata } = require("documentation/questions");
const Paginator = require("documentation/questions/paginator");

const views = path.join(__dirname, "../../../views/questions");
const read = (name) => fs.readFileSync(path.join(views, name), "utf8");

describe("questions views", function () {
  const tag = 'a"b<c> & d';

  it("encodes tags in the tags page links", function () {
    const html = mustache.render(
      read("tags.html"),
      {
        tags: [{ tag, count: 2, slug: tagLink(tag).slug }],
        paginator: Paginator(1, 10, 25, "/questions/tags"),
      },
      { "questions-paginator": read("questions-paginator.html") }
    );

    const $ = cheerio.load(html);
    const link = $(".questions-tags a");

    expect(link.length).toBe(1);
    expect(link.attr("href")).toBe(
      "/questions/tagged/" + encodeURIComponent(tag)
    );
    expect(link.attr("href")).toBe("/questions/tagged/a%22b%3Cc%3E%20%26%20d");
    expect(link.contents().first().text()).toBe(tag + " ");
    expect(html).not.toContain('a"b<c>');
  });

  it("encodes tags in question rows", function () {
    const html = mustache.render(read("question-row.html"), {
      id: "1",
      title: "Title",
      tags: [tagLink(tag), tagLink("json-feed")],
    });

    const $ = cheerio.load(html);
    const links = $(".tag-chip");

    expect(links.eq(0).attr("href")).toBe(
      "/questions/tagged/" + encodeURIComponent(tag)
    );
    expect(links.eq(0).text()).toBe(tag);
    expect(links.eq(1).attr("href")).toBe("/questions/tagged/json-feed");
  });

  it("encodes the tag in the paginator's links", function () {
    const base = "/questions/tagged/" + encodeURIComponent(tag);
    const html = mustache.render(read("questions-paginator.html"), {
      base: "/questions",
      paginator: Paginator(2, 10, 30, base),
    });

    const $ = cheerio.load(html);
    const hrefs = $("a")
      .map((i, el) => $(el).attr("href"))
      .get();

    expect(hrefs.length).toBe(5);
    for (const href of hrefs)
      expect(href.startsWith(base + "/page-")).toBe(true);
    expect(html).not.toContain('a"b<c>');
  });

  it("drops quotes, angle brackets and control characters from tags", function () {
    expect(parseTags(' one, "two"<b>,, a & b ,\u0000')).toEqual([
      "one",
      "twob",
      "a & b",
    ]);
    expect(parseTags(["x", "y, z"])).toEqual(["x", "y", "z"]);
    expect(parseTags(undefined)).toEqual([]);
  });

  it("keeps CDATA sections in the feed closed", function () {
    const xml = mustache.render(read("_feed.rss"), {
      url: "https://example.com",
      topics: [
        {
          id: "1",
          url: "https://example.com/questions/1",
          title: cdata("a ]]><script>x</script>"),
          body: cdata("<p>b ]]> c</p>"),
          author: "Anonymous",
        },
      ],
    });

    const $ = cheerio.load(xml, { xml: true });
    expect($("item > title").text().trim()).toBe("a ]]><script>x</script>");
    expect($("item > description").text().trim()).toBe("<p>b ]]> c</p>");
    expect($("item script").length).toBe(0);
  });
});
