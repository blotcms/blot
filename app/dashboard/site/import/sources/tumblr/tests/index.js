describe("Tumblr importer", function () {
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const tumblr = require("../index");
  const parse = require("../parse");
  const fakeFetch = require("../../../helper/tests/fake_fetch");
  const { rejection } = fakeFetch;

  // A page of the v1 API, as Tumblr sends it
  const apiPage = (posts, total) =>
    "var tumblr_api_read = " +
    JSON.stringify({
      tumblelog: { title: "Ada", name: "ada" },
      "posts-start": 0,
      "posts-total": total,
      posts,
    }) +
    ";";

  const post = (id, fields) =>
    Object.assign(
      {
        id: String(id),
        url: `https://ada.tumblr.com/post/${id}`,
        "url-with-slug": `https://ada.tumblr.com/post/${id}/post-${id}`,
        type: "regular",
        "unix-timestamp": 1700000000 + id,
        slug: `post-${id}`,
        tags: ["bread"],
      },
      fields
    );

  it("turns each kind of post into HTML", function () {
    const html = (fields) => parse.body(post(1, fields)).html;

    expect(
      html({
        type: "photo",
        "photo-caption": "<p>Two loaves</p>",
        photos: [
          {
            "photo-url-1280": "https://64.media.tumblr.com/a.jpg",
            caption: "",
          },
          {
            "photo-url-500": "https://64.media.tumblr.com/b.jpg",
            caption: "Rye",
          },
        ],
      })
    ).toBe(
      '<figure><img src="https://64.media.tumblr.com/a.jpg"></figure>\n<figure><img src="https://64.media.tumblr.com/b.jpg"><figcaption>Rye</figcaption></figure><p>Two loaves</p>'
    );
    expect(
      parse.body(
        post(1, {
          type: "link",
          "link-url": "https://example.com/?a=1&b=2",
          "link-text": "Example",
          "link-description": "<p>Worth a look</p>",
        })
      )
    ).toEqual({
      title: "Example",
      html: '<p><a href="https://example.com/?a=1&amp;b=2">Example</a></p><p>Worth a look</p>',
    });
    expect(
      html({ type: "quote", "quote-text": "Bake.", "quote-source": "Ada" })
    ).toBe("<blockquote>Bake.</blockquote><p>Ada</p>");
    expect(
      html({
        type: "conversation",
        conversation: [{ label: "A:", phrase: "Hi <there>" }],
      })
    ).toBe("<p><strong>A:</strong> Hi &lt;there&gt;</p>");
    expect(
      html({ type: "answer", question: "Why rye?", answer: "<p>Flavour.</p>" })
    ).toBe("<blockquote>Why rye?</blockquote><p>Flavour.</p>");
  });

  it("parses a blog's address", function () {
    expect(parse.parseBlog("ada")).toBe("ada.tumblr.com");
    expect(parse.parseBlog("https://ada.tumblr.com/post/1")).toBe(
      "ada.tumblr.com"
    );
    expect(parse.parseBlog("https://www.tumblr.com/ada")).toBe(
      "ada.tumblr.com"
    );
    expect(parse.parseBlog("blog.example.com")).toBe("blog.example.com");
    expect(() => parse.parseBlog("")).toThrow();
    expect(() => parse.parseBlog("https://www.tumblr.com/")).toThrow();
  });

  describe("v2 API", function () {
    const v2 = require("../v2");

    it("maps each kind of v2 post onto the v1 fields", function () {
      const { total, posts } = v2.readPage(
        JSON.stringify({
          response: {
            total_posts: 3,
            posts: [
              {
                type: "photo",
                id_string: "9",
                post_url: "https://ada.tumblr.com/post/9/loaves",
                slug: "loaves",
                timestamp: 1700000000,
                tags: ["bread"],
                caption: "<p>Two loaves</p>",
                photos: [
                  {
                    caption: "Rye",
                    original_size: { url: "https://64.media.tumblr.com/a.jpg" },
                  },
                  {
                    alt_sizes: [
                      {
                        url: "https://64.media.tumblr.com/b_250.jpg",
                        width: 250,
                      },
                      {
                        url: "https://64.media.tumblr.com/b_1280.jpg",
                        width: 1280,
                      },
                    ],
                  },
                ],
              },
              {
                type: "chat",
                title: "Bakery",
                dialogue: [{ label: "A:", phrase: "Rye?" }],
                reblogged_from_url: "https://bob.tumblr.com/post/1",
              },
              { type: "text", title: "Hello", body: "<p>Hi</p>" },
            ],
          },
        })
      );

      expect(total).toBe(3);
      const [photo, chat, text] = posts.map((post) => parse.body(post));
      expect(photo.html).toBe(
        '<figure><img src="https://64.media.tumblr.com/a.jpg"><figcaption>Rye</figcaption></figure>\n' +
          '<figure><img src="https://64.media.tumblr.com/b_1280.jpg"></figure><p>Two loaves</p>'
      );
      expect(parse.toEntry(posts[0])).toEqual(
        jasmine.objectContaining({
          slug: "loaves",
          permalink: "/post/9/loaves",
          tags: ["bread"],
          dateStamp: 1700000000 * 1000,
        })
      );
      expect(chat).toEqual({
        title: "Bakery",
        html: "<p><strong>A:</strong> Rye?</p>",
      });
      expect(parse.isReblog(posts[1])).toBe(true);
      expect(text).toEqual({ title: "Hello", html: "<p>Hi</p>" });
    });

    it("is used, 20 posts a page, when there is a consumer key", async function () {
      const config = require("../../../../../../config");
      const output = await fs.mkdtemp(path.join(os.tmpdir(), "tumblr-v2-"));
      const key = config.tumblr.key;
      config.tumblr.key = "test-key";
      try {
        const page = (offset, posts) =>
          JSON.stringify({ response: { total_posts: 21, posts } });
        const posts = [];
        for (let id = 1; id <= 21; id++)
          posts.push({
            type: "text",
            id_string: String(id),
            post_url: `https://ada.tumblr.com/post/${id}/post-${id}`,
            slug: `post-${id}`,
            timestamp: 1700000000 + id,
            body: `<p>Post ${id}</p>`,
          });
        const base =
          "https://api.tumblr.com/v2/blog/ada.tumblr.com/posts?api_key=test-key&limit=20";
        const fetch = fakeFetch({
          [base + "&offset=0&reblog_info=true"]: page(0, posts.slice(0, 20)),
          [base + "&offset=20&reblog_info=true"]: page(20, posts.slice(20)),
        });

        const result = await tumblr(output, () => {}, {
          host: "ada.tumblr.com",
        });
        expect(result.imported).toBe(21);
        expect(fetch.many.calls.count()).toBe(2);
      } finally {
        config.tumblr.key = key;
        await fs.remove(output);
      }
    });
  });

  describe("import", function () {
    let output;

    const config = require("../../../../../../config");
    let key;

    // These read the keyless v1 API
    beforeEach(async function () {
      key = config.tumblr.key;
      config.tumblr.key = undefined;
      output = await fs.mkdtemp(path.join(os.tmpdir(), "tumblr-import-"));
    });

    afterEach(async function () {
      config.tumblr.key = key;
      await fs.remove(output);
    });

    const API = "https://ada.tumblr.com/api/read/json?num=50";

    it("reads every page and leaves out reblogs unless asked", async function () {
      const first = [];
      for (let id = 1; id <= 50; id++)
        first.push(post(id, { "regular-body": `<p>Post ${id}</p>` }));
      const second = [
        post(51, { "regular-title": "Last one", "regular-body": "<p>End</p>" }),
        post(52, {
          "regular-body": "<p>Theirs</p>",
          "reblogged-from-url": "https://bob.tumblr.com/post/9",
        }),
      ];
      const fetch = fakeFetch({
        [API + "&start=0"]: apiPage(first, 52),
        [API + "&start=50"]: apiPage(second, 52),
      });

      const result = await tumblr(output, () => {}, { host: "ada.tumblr.com" });
      expect(result.imported).toBe(51);
      expect(fetch.many.calls.count()).toBe(2);

      const year = String(new Date(1700000051 * 1000).getFullYear());
      const files = await fs.readdir(path.join(output, year));
      const last = files.find((name) => name.endsWith("post-51.txt"));
      const text = await fs.readFile(path.join(output, year, last), "utf8");
      expect(text).toContain("Tags: bread");
      expect(text).toContain("Link: /post/51/post-51");
      expect(text).toContain("# Last one");
      expect(files.some((name) => name.includes("post-52"))).toBe(false);
    });

    it("explains a blog with only reblogs, and one it can't read", async function () {
      fakeFetch({
        [API + "&start=0"]: apiPage(
          [post(1, { "regular-body": "<p>x</p>", "reblogged-root-url": "x" })],
          1
        ),
      });
      expect(
        (await rejection(tumblr(output, () => {}, { host: "ada.tumblr.com" })))
          .message
      ).toMatch(/Include reblogs/);
      expect(
        (await rejection(tumblr(output, () => {}, { host: "gone.tumblr.com" })))
          .message
      ).toMatch(/couldn't read gone.tumblr.com/);
    });
  });
});
