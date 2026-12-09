describe("X importer", function () {
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const x = require("../index");
  const fakeFetch = require("../../../helper/tests/fake_fetch");
  const { rejection } = fakeFetch;
  const zip = require("../../../helper/tests/zip");

  const script = (items, name = "tweets") =>
    `window.YTD.${name}.part0 = ${JSON.stringify(items)}`;

  function tweet(fields) {
    return Object.assign(
      {
        id_str: "1",
        created_at: "Wed Oct 10 20:19:24 +0000 2018",
        full_text: "Hello",
        entities: { hashtags: [], urls: [] },
      },
      fields
    );
  }

  describe("parsing", function () {
    it("reads the window.YTD wrapper, with or without { tweet }", function () {
      const plain = [tweet({ id_str: "1" })];
      expect(x.tweetsIn(script(plain.map((tweet) => ({ tweet }))))).toEqual(
        plain
      );
      expect(x.tweetsIn(script(plain))).toEqual(plain);
      expect(x.tweetsIn(script(plain, "tweet"))).toEqual(plain);
      expect(x.tweetsIn("module.exports = " + JSON.stringify(plain))).toEqual(
        plain
      );
    });

    it("turns text, links and media into HTML", function () {
      const html = x.toHTML(
        tweet({
          full_text:
            "Tom &amp; Jerry <3 @ada\nsecond line https://t.co/aaa\n\nNew paragraph https://t.co/bbb",
          entities: {
            urls: [
              {
                url: "https://t.co/aaa",
                expanded_url: "https://example.com/a",
              },
            ],
            media: [{ url: "https://t.co/bbb", type: "photo" }],
          },
          extended_entities: {
            media: [
              {
                url: "https://t.co/bbb",
                type: "photo",
                media_url_https: "https://pbs.twimg.com/media/a.jpg",
                ext_alt_text: "A cat",
              },
              {
                url: "https://t.co/bbb",
                type: "video",
                media_url_https: "https://pbs.twimg.com/thumb.jpg",
                video_info: {
                  variants: [
                    {
                      content_type: "application/x-mpegURL",
                      url: "https://video.twimg.com/a.m3u8",
                    },
                    {
                      bitrate: "832000",
                      content_type: "video/mp4",
                      url: "https://video.twimg.com/low.mp4",
                    },
                    {
                      bitrate: "2176000",
                      content_type: "video/mp4",
                      url: "https://video.twimg.com/high.mp4",
                    },
                  ],
                },
              },
            ],
          },
        })
      );
      // Escaped for Markdown too, so "<3" stays as written
      expect(html).toContain("Tom &amp; Jerry \\&lt;3 @ada<br>");
      expect(html).toContain(
        'second line <a href="https://example.com/a">https://example.com/a</a></p>'
      );
      expect(html).toContain("<p>New paragraph</p>");
      expect(html).not.toContain("t.co");
      expect(html).toContain(
        '<img src="https://pbs.twimg.com/media/a.jpg" alt="A cat">'
      );
      expect(html).toContain('<a href="https://video.twimg.com/high.mp4">');
      expect(html).not.toContain("low.mp4");
      expect(html).not.toContain("m3u8");
    });

    it("names each post after its first words, or its id", function () {
      expect(
        x.nameOf(
          tweet({
            full_text:
              "Reading &amp; writing https://t.co/abc today: it’s a long day, isn't it",
          })
        )
      ).toBe("Reading writing today it’s a long");
      expect(
        x.nameOf(tweet({ id_str: "77", full_text: "https://t.co/x" }))
      ).toBe("77");
      expect(x.toEntry(tweet({ full_text: "Hi there" })).slug).toBe("Hi there");
    });

    it("leaves out retweets, replies to others and old versions of edits", function () {
      const tweets = [
        tweet({ id_str: "1" }),
        tweet({ id_str: "2", full_text: "RT @ada: hi" }),
        tweet({ id_str: "3", retweeted_status: {} }),
        tweet({
          id_str: "4",
          in_reply_to_user_id_str: "99",
          in_reply_to_status_id_str: "500",
        }),
        tweet({
          id_str: "5",
          in_reply_to_user_id_str: "7",
          in_reply_to_status_id_str: "1",
        }),
        tweet({
          id_str: "6",
          in_reply_to_user_id_str: "42",
          in_reply_to_status_id_str: "600",
        }),
        tweet({
          id_str: "10",
          edit_info: { initial: { editTweetIds: ["10", "11"] } },
        }),
        tweet({
          id_str: "11",
          edit_info: { edit: { initialTweetId: "10" } },
        }),
      ];

      const skipped = {};
      const kept = x.select(tweets, "42", skipped).map((t) => t.id_str);
      expect(kept.sort()).toEqual(["1", "11", "5", "6"]);
      expect(skipped).toEqual({ retweet: 2, reply: 1, edited: 1 });

      // Without account.js, a reply is kept only if it is to a tweet here
      expect(
        x
          .select(tweets, null)
          .map((t) => t.id_str)
          .sort()
      ).toEqual(["1", "11", "5"]);
    });

    it("keeps a self-reply to a tweet in another part, without account.js", function () {
      const part = [
        tweet({ id_str: "20" }),
        tweet({
          id_str: "21",
          in_reply_to_user_id_str: "42",
          in_reply_to_status_id_str: "20",
        }),
        // Its tweet is in another part, but it answers the same account
        tweet({
          id_str: "22",
          in_reply_to_user_id_str: "42",
          in_reply_to_status_id_str: "5",
        }),
        tweet({
          id_str: "23",
          in_reply_to_user_id_str: "99",
          in_reply_to_status_id_str: "6",
        }),
      ];
      expect(x.select(part, null).map((t) => t.id_str)).toEqual([
        "20",
        "21",
        "22",
      ]);
    });
  });

  describe("import", function () {
    let directory, output;

    beforeEach(async function () {
      fakeFetch();
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "x-import-"));
      output = path.join(directory, "output");
    });

    afterEach(async function () {
      await fs.remove(directory);
    });

    const items = [
      {
        tweet: tweet({
          id_str: "1049",
          full_text: "A photo #blot https://t.co/img",
          entities: {
            hashtags: [{ text: "blot" }],
            urls: [],
            media: [{ url: "https://t.co/img", type: "photo" }],
          },
          extended_entities: {
            media: [
              {
                url: "https://t.co/img",
                type: "photo",
                media_url_https: "https://pbs.twimg.com/media/a.jpg",
              },
            ],
          },
        }),
      },
      { tweet: tweet({ id_str: "2", full_text: "RT @ada: no" }) },
    ];

    async function written() {
      return require("../../../helper/walk")(output).map((file) =>
        path.relative(output, file)
      );
    }

    it("imports a tweets.js file on its own", async function () {
      const source = path.join(directory, "tweets.js");
      await fs.outputFile(source, script(items));

      const result = await x(source, output, () => {});
      expect(result.imported).toBe(1);

      const files = await written();
      expect(files.length).toBe(1);
      const post = await fs.readFile(path.join(output, files[0]), "utf8");
      expect(files[0]).toBe("2018/10-10-A-photo-blot.txt");
      expect(post).toContain("Date: 2018-10-");
      expect(post).toContain("Tags: blot");
      expect(post).toContain("Link: /status/1049");
      expect(post).toContain("A photo #blot");
      expect(post).toContain("https://pbs.twimg.com/media/a.jpg");
      expect(post).not.toContain("t.co");
      expect(post).not.toContain("\n# ");
    });

    it("reads only the tweets files of a zip, including parts", async function () {
      const source = path.join(directory, "archive.zip");
      await zip(source, {
        "data/account.js":
          'window.YTD.account.part0 = [{"account":{"accountId":"42"}}]',
        "data/tweets-part1.js": script([
          {
            tweet: tweet({
              id_str: "10",
              in_reply_to_user_id_str: "42",
              in_reply_to_status_id_str: "999",
            }),
          },
        ]),
        "data/tweets-part2.js": script([{ tweet: tweet({ id_str: "20" }) }]),
        "data/direct-messages.js": "not read",
        "tweets_media/1-a.jpg": "not read",
      });

      const result = await x(source, output, () => {});
      expect(result.imported).toBe(2);
    });

    it("explains a file or zip without tweets", async function () {
      const source = path.join(directory, "empty.zip");
      await zip(source, { "data/account.js": "window.YTD.account.part0 = []" });
      const error = await rejection(x(source, output, () => {}));
      expect(error.message).toMatch(/Upload the data\/tweets\.js file/);

      const plain = path.join(directory, "nothing.js");
      await fs.outputFile(plain, "hello");
      const other = await rejection(x(plain, output, () => {}));
      expect(other.message).toMatch(/tweets\.js/);
    });
  });
});
