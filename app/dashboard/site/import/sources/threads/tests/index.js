describe("Threads importer", function () {
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const sharp = require("sharp");
  const threads = require("../index");
  const fakeFetch = require("../../../helper/tests/fake_fetch");
  const { rejection } = fakeFetch;
  const zip = require("../../../helper/tests/zip");
  const walk = require("../../../helper/walk");
  const { Archive } = require("../../../helper/archive");

  // What Meta writes: each UTF-8 byte of a string as its own character
  const mojibake = (text) => Buffer.from(text, "utf8").toString("latin1");

  // The JSON as Meta writes it, with \u00XX escapes for those characters
  const metaJSON = (value) =>
    JSON.stringify(value).replace(
      /[\u0080-ÿ]/g,
      (c) => "\\u00" + c.charCodeAt(0).toString(16)
    );

  const photo = (color) =>
    sharp({
      create: { width: 8, height: 6, channels: 3, background: color },
    })
      .png()
      .toBuffer();

  function media(uri, time, title, reply = false) {
    return {
      uri,
      creation_timestamp: time,
      media_metadata: { camera_metadata: { has_camera_metadata: false } },
      title,
      cross_post_source: { source_app: "THREADS" },
      text_app_post: {
        reply_control: "everyone",
        geo_gated_country_list: "",
        is_reply: reply,
      },
    };
  }

  describe("posts", function () {
    it("keeps a person's own posts, with the words of the first media, and leaves out replies", function () {
      const posts = threads.fromPosts({
        text_post_app_text_posts: [
          {
            media: [
              media("media/posts/1/a.png", 1700000100, "Two photos"),
              media("media/posts/1/b.png", 1700000050, ""),
            ],
          },
          { media: [media("", 1700000200, "Words only")] },
          { media: [media("", 1700000300, "A reply", true)] },
          { media: [] },
        ],
      });

      expect(posts).toEqual([
        {
          caption: "Two photos",
          time: 1700000050000,
          uris: ["media/posts/1/a.png", "media/posts/1/b.png"],
        },
        { caption: "Words only", time: 1700000200000, uris: [] },
        { caption: "", time: undefined, uris: [] },
      ]);
    });

    it("has no posts in JSON of another shape", function () {
      expect(threads.fromPosts([])).toEqual([]);
      expect(threads.fromPosts({ text_post_app_media_likes: [] })).toEqual([]);
    });
  });

  describe("import", function () {
    let directory, source, output, red, blue;

    beforeEach(async function () {
      fakeFetch();
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "threads-"));
      source = path.join(directory, "threads-export.zip");
      output = path.join(directory, "output");
      red = await photo("#ff0000");
      blue = await photo("#0000ff");
    });

    afterEach(async function () {
      await fs.remove(directory);
    });

    // Runs the importer on zips on disk, as it is given the uploaded ones
    async function run(...paths) {
      const archives = [];
      try {
        for (const zipPath of paths)
          archives.push(await Archive.open({ path: zipPath }));
        return await threads(archives, output, () => {});
      } finally {
        archives.forEach((archive) => archive.close());
      }
    }

    const files = () =>
      walk(output)
        .map((file) => path.relative(output, file))
        .sort();

    const read = (name) => fs.readFile(path.join(output, name), "utf8");

    it("writes each post with its words, tags, date and photos", async function () {
      await zip(source, {
        "threads/threads_and_replies.json": metaJSON({
          text_post_app_text_posts: [
            {
              media: [
                media(
                  "media/posts/200/a.png",
                  1673780000,
                  mojibake("Café 😀 <b>& more</b>\nsecond line #travel")
                ),
                media("media/posts/200/b.png", 1673780001, ""),
                media("media/posts/200/clip.mp4", 1673780002, ""),
              ],
            },
            { media: [media("", 1673790000, "Just some words")] },
            // A thread with no picture names a text file, which isn't read
            {
              media: [
                media("media/posts/201/201", 1673800000, "A text thread"),
              ],
            },
            { media: [media("", 1673810000, "Replying to someone", true)] },
            // No words and no picture
            { media: [media("", 1673820000, "")] },
          ],
        }),
        "threads/liked_threads.json": "not read",
        "threads/followers.json": "not read",
        "messages/inbox/x/message_1.json": "not read",
        "media/posts/200/a.png": red,
        "media/posts/200/b.png": blue,
        "media/posts/200/clip.mp4": "video",
        "media/posts/201/201": "A text thread",
      });

      const result = await run(source);
      expect(result.imported).toBe(3);

      const written = files();
      expect(written.filter((name) => /\.mp4$/.test(name))).toEqual([]);
      expect(written.filter((name) => /\.png$/.test(name)).length).toBe(2);
      const posts = written.filter((name) => name.endsWith(".txt"));
      expect(posts.length).toBe(3);
      expect(posts.join()).not.toContain("Replying");

      const texts = await Promise.all(posts.map(read));
      const one = texts.find((text) => text.includes("second line"));
      expect(one).toContain("Café 😀");
      // Plain text: its <b> stays visible, not bold
      expect(one).toContain("\\<b\\>& more\\</b\\>");
      expect(one).toContain("Tags: travel");
      expect(one).toMatch(/Date: 2023-01-1\d/);
      expect(one.indexOf("_a.png")).toBeLessThan(one.indexOf("_b.png"));
      expect(one).not.toMatch(/^# /m);

      expect(texts.some((text) => text.includes("Just some words"))).toBe(true);
      expect(texts.some((text) => text.includes("A text thread"))).toBe(true);

      const image = written.find((name) => name.endsWith("_a.png"));
      expect((await sharp(path.join(output, image)).metadata()).format).toBe(
        "png"
      );
    });

    it("finds the posts under your_instagram_activity and the photos in another zip", async function () {
      const other = path.join(directory, "threads-export-2.zip");
      await zip(source, {
        "your_instagram_activity/threads/threads_and_replies.json": metaJSON({
          text_post_app_text_posts: [
            {
              media: [
                media(
                  "your_instagram_activity/media/posts/1/a.png",
                  1500000000,
                  "From two zips"
                ),
              ],
            },
          ],
        }),
      });
      await zip(other, { "your_instagram_activity/media/posts/1/a.png": red });

      const result = await run(source, other);
      expect(result.imported).toBe(1);
      expect(files().filter((name) => /\.png$/.test(name)).length).toBe(1);
    });

    it("explains an export in HTML, and a zip without posts", async function () {
      await zip(source, {
        "threads/threads_and_replies.html": "<html></html>",
      });
      const html = await rejection(run(source));
      expect(html.message).toMatch(/choose JSON/);

      const empty = path.join(directory, "empty.zip");
      await zip(empty, {
        "threads/threads_and_replies.json": metaJSON({
          text_post_app_text_posts: [
            { media: [media("", 1673780000, "A reply", true)] },
          ],
        }),
      });
      const none = await rejection(run(empty));
      expect(none.message).toMatch(/no Threads posts/);
    });
  });
});
