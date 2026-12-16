describe("Day One importer", function () {
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const sharp = require("sharp");
  const dayOne = require("../index");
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

  it("takes the title from a first line that is a heading", function () {
    expect(dayOne.splitTitle("# A day at the sea\n\nWe went.")).toEqual({
      title: "A day at the sea",
      text: "We went.",
    });
    expect(dayOne.splitTitle("## 1\\. Plans \\(rough\\)\nText")).toEqual({
      title: "1. Plans (rough)",
      text: "Text",
    });
    expect(dayOne.splitTitle("Just a first line\n\nMore")).toEqual({
      title: "",
      text: "Just a first line\n\nMore",
    });
    expect(dayOne.splitTitle("#nospace tag\nMore").title).toBe("");
  });

  it("names an entry without a title after its first words", function () {
    expect(
      dayOne.nameOf(
        "![](dayone-moment://AB-1)\nWoke up late and went to the market"
      )
    ).toBe("Woke up late and went to");
    expect(dayOne.nameOf("![](dayone-moment://AB-1)")).toBe("Entry");
  });

  it("dates an entry by the clock in the time zone it was written in", function () {
    expect(dayOne.wallClock("2020-03-01T23:30:00Z", "Pacific/Auckland")).toBe(
      Date.UTC(2020, 2, 2, 12, 30)
    );
    expect(dayOne.wallClock("2020-03-01T23:30:00Z", "America/New_York")).toBe(
      Date.UTC(2020, 2, 1, 18, 30)
    );
    expect(dayOne.wallClock("2020-03-01T23:30:00Z", "Nowhere/Land")).toBe(
      Date.UTC(2020, 2, 1, 23, 30)
    );
    expect(dayOne.wallClock("nonsense", "Europe/London")).toBeUndefined();
  });

  describe("import", function () {
    let directory, source, output, red, blue;

    beforeEach(async function () {
      fakeFetch();
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "day-one-"));
      source = path.join(directory, "day-one-export.zip");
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
        return await dayOne(archives, output, () => {});
      } finally {
        archives.forEach((archive) => archive.close());
      }
    }

    const files = () =>
      walk(output)
        .map((file) => path.relative(output, file))
        .sort();

    const read = (name) => fs.readFile(path.join(output, name), "utf8");

    const journal = (entries) =>
      JSON.stringify({ metadata: { version: "1.0" }, entries });

    it("writes each entry with its title, tags, date and photos where the text had them", async function () {
      await zip(source, {
        "Journal.json": journal([
          {
            uuid: "E1",
            creationDate: "2020-03-01T15:30:00Z",
            modifiedDate: "2020-03-02T10:00:00Z",
            timeZone: "Europe/London",
            starred: true,
            tags: ["travel", "sea"],
            text: "# A day at the sea\n\nWe went down\\. It was *warm*.\n\n![](dayone-moment://PH-1)\n\nThen home.\n\n![](dayone-moment:/video/VID-1)",
            richText: '{"contents":[{"text":"ignored"}]}',
            location: { placeName: "The beach", latitude: 1, longitude: 2 },
            weather: { conditionsDescription: "Sunny" },
            photos: [
              { identifier: "PH-1", md5: "aaa111", type: "png" },
              { identifier: "PH-2", md5: "bbb222", type: "png" },
            ],
            videos: [{ identifier: "VID-1", md5: "ccc333", type: "mov" }],
          },
          {
            uuid: "E2",
            creationDate: "2020-03-05T09:00:00Z",
            text: "Woke up late and went to the market\\. Bought bread\\.",
          },
          {
            uuid: "E3",
            creationDate: "2020-03-06T09:00:00Z",
            text: "![](dayone-moment://GONE)",
            photos: [{ identifier: "GONE", md5: "nope", type: "jpeg" }],
          },
          { uuid: "E4", creationDate: "2020-03-07T09:00:00Z", text: "" },
        ]),
        "photos/aaa111.png": red,
        "photos/bbb222.png": blue,
        "videos/ccc333.mov": "video",
        "audios/ddd444.m4a": "audio",
      });

      const result = await run(source);
      expect(result.imported).toBe(2);

      const written = files();
      expect(written.some((name) => /\.(mov|m4a)$/.test(name))).toBe(false);

      const texts = await Promise.all(
        written.filter((name) => /\.txt$/.test(name)).map((name) => read(name))
      );
      const sea = texts.find((text) => text.includes("# A day at the sea"));
      expect(sea).toContain("Date: 2020-03-01");
      expect(sea).toContain("Tags: travel, sea, starred");
      expect(sea).not.toContain("Link:");
      expect(sea.match(/A day at the sea/g).length).toBe(1);
      expect(sea).toContain("We went down\\. It was *warm*.");
      // PH-1 stays where the text put it, PH-2, which it doesn't mention,
      // follows the text
      expect(sea.indexOf("![](_aaa111.png)")).toBeLessThan(
        sea.indexOf("Then home")
      );
      expect(sea.indexOf("Then home")).toBeLessThan(
        sea.indexOf("![](_bbb222.png)")
      );
      expect(sea).not.toContain("dayone-moment");
      expect(sea).not.toContain("ignored");
      expect(sea).not.toContain("Sunny");

      expect(
        written.some((name) => /03-05-Woke-up-late-and-went-to/i.test(name))
      ).toBe(true, written.join("\n"));
      expect(texts.some((text) => text.includes("dayone-moment"))).toBe(false);

      const image = written.find((name) => name.endsWith("_aaa111.png"));
      expect((await sharp(path.join(output, image)).metadata()).format).toBe(
        "png"
      );
    });

    it("removes a missing photo with writing beside it, keeping the line", async function () {
      await zip(source, {
        "Journal.json": journal([
          {
            uuid: "E1",
            creationDate: "2020-03-01T15:30:00Z",
            text: "Before\n![](dayone-moment://GONE) after",
            photos: [{ identifier: "GONE", md5: "nope", type: "jpeg" }],
          },
        ]),
      });

      await run(source);
      const [name] = files().filter((name) => /\.txt$/.test(name));
      const text = await read(name);
      expect(text).toContain("Before\n after");
      expect(text).not.toContain("dayone-moment");
    });

    it("collapses the blank lines a left-out photo leaves", async function () {
      await zip(source, {
        "Journal.json": journal([
          {
            uuid: "E1",
            creationDate: "2020-03-01T15:30:00Z",
            text: "First\n\n![](dayone-moment://GONE)\n\n![](dayone-moment:/video/V)\n\n\n\nLast",
            photos: [{ identifier: "GONE", md5: "nope", type: "jpeg" }],
          },
        ]),
      });

      await run(source);
      const [name] = files().filter((name) => /\.txt$/.test(name));
      expect(await read(name)).toContain("First\n\nLast");
    });

    it("skips an entry whose only photo can't be imported", async function () {
      await zip(source, {
        "Journal.json": journal([
          {
            uuid: "E1",
            creationDate: "2020-03-01T15:30:00Z",
            text: "# Only a photo\n\n![](dayone-moment://BAD)",
            photos: [{ identifier: "BAD", md5: "bad1", type: "jpeg" }],
          },
          {
            uuid: "E2",
            creationDate: "2020-03-02T15:30:00Z",
            text: "# Kept\n\nWords",
          },
        ]),
        "photos/bad1.jpeg": "not an image",
      });

      const result = await run(source);
      expect(result.imported).toBe(1);
      const texts = await Promise.all(
        files()
          .filter((name) => /\.txt$/.test(name))
          .map((name) => read(name))
      );
      expect(texts.length).toBe(1);
      expect(texts[0]).toContain("Kept");
    });

    it("tags entries with their journal when there are several", async function () {
      await zip(source, {
        "Journal.json": journal([
          {
            uuid: "A",
            creationDate: "2020-01-01T12:00:00Z",
            text: "# One\n\nx",
          },
        ]),
        "Travel.json": journal([
          {
            uuid: "B",
            creationDate: "2020-01-02T12:00:00Z",
            text: "# Two\n\ny",
          },
        ]),
      });

      const result = await run(source);
      expect(result.imported).toBe(2);
      const texts = await Promise.all(
        files()
          .filter((name) => /\.txt$/.test(name))
          .map((name) => read(name))
      );
      expect(texts.find((text) => text.includes("# One"))).toContain(
        "Tags: Journal"
      );
      expect(texts.find((text) => text.includes("# Two"))).toContain(
        "Tags: Travel"
      );
    });

    it("finds photos in a later zip", async function () {
      await zip(source, {
        "Journal.json": journal([
          {
            uuid: "A",
            creationDate: "2020-01-01T12:00:00Z",
            text: "# One\n\n![](dayone-moment://P)",
            photos: [{ identifier: "P", md5: "ABC123", type: "jpeg" }],
          },
        ]),
      });
      const second = path.join(directory, "second.zip");
      await zip(second, { "photos/abc123.jpeg": red });

      const result = await run(source, second);
      expect(result.imported).toBe(1);
      expect(files().some((name) => name.endsWith("_abc123.png"))).toBe(true);
    });

    it("explains an archive without journal entries", async function () {
      await zip(source, { "photos/a.jpeg": red });
      const error = await rejection(run(source));
      expect(error.message).toMatch(/no journal entries/);
    });
  });
});
