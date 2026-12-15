describe("Instagram importer", function () {
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const sharp = require("sharp");
  const instagram = require("../index");
  const fakeFetch = require("../../../helper/tests/fake_fetch");
  const { rejection } = fakeFetch;
  const zip = require("../../../helper/tests/zip");
  const walk = require("../../../helper/walk");
  const { Archive } = require("../../../helper/archive");

  // What Instagram writes: each UTF-8 byte of a string as its own character
  const mojibake = (text) => Buffer.from(text, "utf8").toString("latin1");

  async function photo(color) {
    return sharp({
      create: { width: 8, height: 6, channels: 3, background: color },
    })
      .png()
      .toBuffer();
  }

  it("repairs strings Instagram wrote as one escape per byte", function () {
    expect(instagram.repair(mojibake("Café 😀"))).toBe("Café 😀");
    expect(instagram.repair("Café")).toBe("Café");
    // Already proper text, or not UTF-8 as bytes: left as it is
    expect(instagram.repair("é 😀")).toBe("é 😀");
    expect(instagram.repair(undefined)).toBe("");
  });

  it("takes hashtags from a caption", function () {
    expect(instagram.hashtags("Fun #travel #Café &#38; a#b #travel")).toEqual([
      "travel",
      "Café",
    ]);
  });

  it("names a post after its caption's first words, or Photo", function () {
    expect(
      instagram.nameOf(
        "So sad we can't #travel in these @times today 🌍 https://x.co/a"
      )
    ).toBe("So sad we can't travel in");
    expect(instagram.nameOf("#gamer #instagamer")).toBe("gamer instagamer");
    expect(instagram.nameOf("")).toBe("Photo");
  });

  it("groups posts so that no group's photos are many or large", function () {
    const entry = (...sizes) => ({
      refs: sizes.map((size) => ({ size })),
    });
    const entries = [];
    for (let i = 0; i < 250; i++) entries.push(entry(1, 1));
    const batches = instagram.batched(entries);

    // 100 files at most: 50 posts of two
    expect(batches.map((batch) => batch.length)).toEqual([50, 50, 50, 50, 50]);
    expect(entries[0].batch).toBe(0);
    expect(entries[249].batch).toBe(4);

    const big = [entry(30 * 1024 * 1024), entry(30 * 1024 * 1024), entry(1)];
    expect(instagram.batched(big).map((batch) => batch.length)).toEqual([1, 2]);
  });

  describe("import", function () {
    let directory, source, output, red, blue;

    beforeEach(async function () {
      fakeFetch();
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "instagram-"));
      source = path.join(directory, "instagram-export.zip");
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
        return await instagram(archives, output, () => {});
      } finally {
        archives.forEach((archive) => archive.close());
      }
    }

    const files = () =>
      walk(output)
        .map((file) => path.relative(output, file))
        .sort();

    it("writes each post with its caption, tags, date and photos, from the recent layout", async function () {
      const caption = "Café 😀 <b>& more</b>\nsecond line #travel";
      await zip(source, {
        "your_instagram_activity/content/posts_1.json": JSON.stringify([
          {
            media: [
              {
                uri: "media/posts/202301/a.jpg",
                creation_timestamp: 1673780000,
                title: mojibake(caption),
              },
            ],
          },
          {
            title: "Two photos",
            creation_timestamp: 1673790000,
            media: [
              { uri: "media/posts/202301/b.png", title: "" },
              { uri: "media/posts/202301/c.png", title: "" },
              { uri: "media/posts/202301/d.mp4", title: "" },
            ],
          },
          { media: [{ uri: "media/posts/202301/clip.mp4", title: "" }] },
        ])
          // Instagram's own escapes, as it writes them
          .replace(
            /[\u0080-ÿ]/g,
            (c) => "\\u00" + c.charCodeAt(0).toString(16)
          ),
        "your_instagram_activity/content/stories.json": "not read",
        "media/posts/202301/a.jpg": red,
        "media/posts/202301/b.png": red,
        "media/posts/202301/c.png": blue,
        "media/posts/202301/d.mp4": "video",
        "media/posts/202301/clip.mp4": "video",
        "messages/inbox/x/message_1.json": "not read",
      });

      const result = await run(source);
      expect(result.imported).toBe(2);

      const written = files();
      expect(written.filter((name) => name.endsWith(".mp4"))).toEqual([]);
      expect(written.filter((name) => name.endsWith("post.txt")).length).toBe(
        2
      );
      expect(written.filter((name) => /\.png$/.test(name)).length).toBe(3);

      const texts = await Promise.all(
        written
          .filter((name) => name.endsWith("post.txt"))
          .map((name) => fs.readFile(path.join(output, name), "utf8"))
      );
      const one = texts.find((text) => text.includes("second line"));
      expect(one).toContain("Café 😀");
      // A caption is plain text: its <b> stays visible, not bold
      expect(one).toContain("\\<b\\>& more\\</b\\>");
      expect(one).toContain("Tags: travel");
      expect(one).toMatch(/Date: 2023-01-1\d/);
      expect(one).toContain("![](_a.png)");
      expect(one).not.toMatch(/^# /m);

      const two = texts.find((text) => text.includes("Two photos"));
      expect(two.indexOf("_b.png")).toBeLessThan(two.indexOf("_c.png"));
      expect(two.indexOf("_c.png")).toBeLessThan(two.indexOf("Two photos"));

      // The bytes are the sandbox's re-encoding, a decodable image
      const image = written.find((name) => name.endsWith("_a.png"));
      expect((await sharp(path.join(output, image)).metadata()).format).toBe(
        "png"
      );
    });

    it("takes the caption from the first photo when the post has none, and finds posts in the older folder and later files", async function () {
      await zip(source, {
        "content/posts_1.json": JSON.stringify([
          {
            media: [
              {
                uri: "media/posts/a.png",
                creation_timestamp: 1500000000,
                title: "Only here",
              },
            ],
          },
        ]),
        "content/posts_2.json": JSON.stringify([
          {
            media: [
              { uri: "media/posts/b.png", creation_timestamp: 1500100000 },
            ],
          },
        ]),
        "media/posts/a.png": red,
        "media/posts/b.png": blue,
      });

      const result = await run(source);
      expect(result.imported).toBe(2);
      const written = files();
      expect(written.filter((name) => name.endsWith("post.txt")).length).toBe(
        2
      );
      const text = await fs.readFile(
        path.join(
          output,
          written.find((name) => name.endsWith("post.txt"))
        ),
        "utf8"
      );
      expect(text).toMatch(/^Date: 2017-07-1\d/);
    });

    it("gives the same files for the same posts in a later export", async function () {
      const posts = (extra) =>
        JSON.stringify(
          [
            {
              title: "Same",
              creation_timestamp: 1673780000,
              media: [{ uri: "media/posts/202301/a.png" }],
            },
          ].concat(extra)
        );
      await zip(source, {
        "content/posts_1.json": posts([]),
        "media/posts/202301/a.png": red,
      });
      await run(source);
      const first = files();
      const bytes = await fs.readFile(path.join(output, first[0]));

      await fs.remove(source);
      await zip(source, {
        "content/posts_1.json": posts([
          {
            title: "New",
            creation_timestamp: 1673790000,
            media: [{ uri: "media/posts/202301/b.png" }],
          },
        ]),
        "media/posts/202301/a.png": red,
        "media/posts/202301/b.png": blue,
      });
      await run(source);
      const second = files();
      expect(second.length).toBe(first.length + 2);
      for (const name of first) expect(second).toContain(name);
      expect(await fs.readFile(path.join(output, first[0]))).toEqual(bytes);
    });

    it("reads the 2020 layout's photos, not its stories or profile", async function () {
      await zip(source, {
        "media.json": JSON.stringify({
          photos: [
            {
              caption: "Na werk 💪 #gym",
              taken_at: "2020-10-08T15:19:30+00:00",
              path: "photos/202010/a.png",
            },
          ],
          stories: [
            {
              caption: "Story",
              taken_at: "2020-10-16T15:08:38+00:00",
              path: "stories/202010/s.png",
            },
          ],
          profile: [{ caption: "", path: "profile/202010/p.png" }],
        }),
        "photos/202010/a.png": red,
        "stories/202010/s.png": blue,
        "profile/202010/p.png": blue,
      });

      const result = await run(source);
      expect(result.imported).toBe(1);
      const written = files();
      expect(written.filter((name) => /\.png$/.test(name)).length).toBe(1);
      const text = await fs.readFile(
        path.join(
          output,
          written.find((name) => name.endsWith("post.txt"))
        ),
        "utf8"
      );
      expect(text).toContain("Na werk 💪 #gym");
      expect(text).toContain("Tags: gym");
      expect(text).not.toContain("Story");
    });

    it("leaves out a file that isn't an image the sandbox can re-encode", async function () {
      await zip(source, {
        "content/posts_1.json": JSON.stringify([
          {
            title: "Fake",
            creation_timestamp: 1673780000,
            media: [{ uri: "media/posts/a.jpg" }],
          },
        ]),
        "media/posts/a.jpg": "<html>not an image</html>",
      });

      await run(source);
      expect(files().some((name) => /\.(jpg|png|html)$/.test(name))).toBe(
        false
      );
    });

    it("finds the posts in one zip and the photos they name in others", async function () {
      const second = path.join(directory, "instagram-export-2.zip");
      const third = path.join(directory, "instagram-export-3.zip");
      await zip(source, {
        "your_instagram_activity/content/posts_1.json": JSON.stringify([
          {
            title: "First",
            creation_timestamp: 1673780000,
            media: [
              { uri: "media/posts/202301/a.png" },
              { uri: "media/posts/202301/b.png" },
            ],
          },
          {
            title: "Second",
            creation_timestamp: 1673790000,
            media: [{ uri: "media/posts/202302/c.png" }],
          },
          {
            title: "No photo anywhere",
            creation_timestamp: 1673800000,
            media: [{ uri: "media/posts/202302/gone.png" }],
          },
        ]),
        "messages/inbox/x/message_1.json": "not read",
      });
      // Photos under a folder above the path the JSON gives
      await zip(second, { "instagram-part-2/media/posts/202301/a.png": red });
      await zip(third, {
        "media/posts/202301/b.png": blue,
        "media/posts/202302/c.png": blue,
        "media/posts/202302/unrelated.png": red,
      });

      const result = await run(source, second, third);
      expect(result.imported).toBe(3);

      const written = files();
      // Three posts' files, and only the photos they name
      expect(written.filter((name) => /\.png$/.test(name)).length).toBe(3);
      expect(written.some((name) => name.includes("unrelated"))).toBe(false);
    });

    it("explains an archive without posts", async function () {
      await zip(source, {
        "your_instagram_activity/messages/inbox/x/message_1.json": "[]",
      });
      const error = await rejection(run(source));
      expect(error.message).toMatch(/choose JSON/);
      expect(error.message).toMatch(/without unzipping/);
    });
  });
});
