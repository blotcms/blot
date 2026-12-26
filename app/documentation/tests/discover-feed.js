describe("the Discover feed", function () {
  const cheerio = require("cheerio");
  const config = require("../../config");
  const { feed } = require("../discover-feed");

  global.test.site();

  const post = (overrides) => ({
    id: "abc123",
    title: "A post",
    url: "https://example.com/a-post",
    added: Date.UTC(2026, 11, 26, 12),
    excerpt: "",
    text: [],
    photos: [],
    site: { name: "A site", url: "https://example.com", address: "" },
    ...overrides,
  });

  const parse = (posts) => cheerio.load(feed(posts), { xml: true });

  it("is dated by when each post was added, with a lasting guid", function () {
    const $ = parse([post()]);

    expect($("item > link").text()).toBe("https://example.com/a-post");
    expect($("item > guid").text()).toBe("abc123");
    expect($("item > guid").attr("isPermaLink")).toBe("false");
    expect($("item > pubDate").text()).toBe("Sat, 26 Dec 2026 12:00:00 GMT");
    expect($("channel > lastBuildDate").text()).toBe(
      "Sat, 26 Dec 2026 12:00:00 GMT"
    );
  });

  it("escapes what a post holds, in the XML and in its HTML", function () {
    const $ = parse([
      post({
        title: "Salt & <b>pepper</b>\u0008",
        excerpt: "<script>alert(1)</script> ]]>",
        site: { name: "<i>Me</i>", url: "https://example.com/?a=1&b=2" },
        photos: [{ src: "https://example.com/a.jpg", width: 4, height: 3 }],
      }),
    ]);

    expect($("item > title").text()).toBe("Salt & <b>pepper</b>");

    const body = cheerio.load($("item > description").text());
    expect(body("script, i").length).toBe(0);
    expect(body("p").first().text()).toBe("<script>alert(1)</script> ]]>");
    expect(body("a").last().attr("href")).toBe("https://example.com/?a=1&b=2");
    // A photo links to its post
    expect(body("img").parent().attr("href")).toBe(
      "https://example.com/a-post"
    );
  });

  it("is served as RSS and answers a revalidation with a 304", async function () {
    const url = config.protocol + config.host + "/discover/feed.rss";
    const res = await this.fetch(url);
    const $ = cheerio.load(await res.text(), { xml: true });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "application/rss+xml; charset=utf-8"
    );
    expect($("channel > link").text()).toBe(
      config.protocol + config.host + "/discover"
    );
    expect($("channel > atom\\:link").attr("href")).toBe(url);

    // Without its own Cache-Control, fetch adds no-cache to a conditional
    // request, which Express answers in full
    const again = await this.fetch(url, {
      headers: {
        "If-None-Match": res.headers.get("etag"),
        "Cache-Control": "max-age=0",
      },
    });
    expect(again.status).toBe(304);
  });
});
