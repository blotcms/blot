describe("Flickr importer", function () {
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const sharp = require("sharp");
  const flickr = require("../index");
  const fakeFetch = require("../../../helper/tests/fake_fetch");
  const zip = require("../../../helper/tests/zip");
  const walk = require("../../../helper/walk");
  const { Archive } = require("../../../helper/archive");

  async function photo(color) {
    return sharp({
      create: { width: 8, height: 6, channels: 3, background: color },
    })
      .jpeg()
      .toBuffer();
  }

  const json = (fields) =>
    JSON.stringify({
      id: "1000000001",
      name: "",
      description: "",
      date_taken: "2010-03-07 16:36:07",
      date_imported: "2010-03-12 17:01:30",
      photopage: "https://www.flickr.com/photos/someone/1000000001/",
      privacy: "public",
      tags: [],
      albums: [],
      ...fields,
    });

  it("recognises titles a camera gave", function () {
    for (const name of [
      "",
      "IMG_1234",
      "DSC01234",
      "P1020304",
      "20190304_1212",
      "x.JPG",
    ])
      expect(flickr.isDefaultTitle(name)).toBe(true, name);
    for (const name of ["Golf at Los Angeles", "Pier 39", "IMG of a cat"])
      expect(flickr.isDefaultTitle(name)).toBe(false, name);
  });

  it("names an untitled photo after its description", function () {
    expect(
      flickr.nameOf("<p>The <b>old</b> pier &amp; the sea at night, again</p>")
    ).toBe("The old pier the sea at");
    expect(flickr.nameOf("")).toBe("Photo");
  });

  it("reads Flickr's dates", function () {
    expect(new Date(flickr.time("2010-03-07 16:36:07")).toISOString()).toBe(
      "2010-03-07T16:36:07.000Z"
    );
    expect(flickr.time("0000-00-00 00:00:00")).toBeUndefined();
  });

  it("keeps only public photos, with tags and albums once each", function () {
    expect(flickr.record({ id: "1000000001", privacy: "friends" })).toBe(null);
    expect(flickr.record({ id: "1000000001" })).toBe(null);
    const made = flickr.record(
      {
        id: "1000000001",
        name: "Pier",
        privacy: "public",
        tags: [{ tag: "Sea" }, { tag: "flickr:x=1", machine_tag: true }],
        albums: [{ title: "sea" }, { title: "Trip" }],
        photopage: "javascript:alert(1)",
      },
      ["Trip", "Holiday"]
    );
    expect(made.tags).toEqual(["Sea", "Trip", "Holiday"]);
    expect(made.url).toBe("");
  });

  describe("import", function () {
    let directory, account, photos1, photos2, output, red, blue;

    beforeEach(async function () {
      fakeFetch();
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "flickr-"));
      account = path.join(directory, "72157-account.zip");
      photos1 = path.join(directory, "data-download-1.zip");
      photos2 = path.join(directory, "data-download-2.zip");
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
        return await flickr(archives, output, () => {});
      } finally {
        archives.forEach((archive) => archive.close());
      }
    }

    const files = () =>
      walk(output)
        .map((file) => path.relative(output, file))
        .sort();

    it("writes public photos found across the zips, and leaves out the rest", async function () {
      await zip(account, {
        "albums.json": JSON.stringify({
          albums: [{ title: "Pier days", photos: ["3333333333"] }],
        }),
        "photo_1111111111.json": json({
          id: "1111111111",
          name: "Golf at Los Angeles",
          description:
            'A view<br />of the <a href="https://example.com/">course</a>\nsecond line',
          tags: [{ tag: "golf" }, { tag: "green" }],
          albums: [{ id: "9", title: "Trips" }],
        }),
        "photo_2222222222.json": json({
          id: "2222222222",
          name: "IMG_1234",
          description: "Sunset over the old pier",
          date_taken: "2012-05-01 20:00:00",
        }),
        "photo_3333333333.json": json({
          id: "3333333333",
          name: "DSC01234",
          description: "",
        }),
        "photo_4444444444.json": json({
          id: "4444444444",
          name: "Secret",
          privacy: "private",
        }),
        "photo_5555555555.json": json({
          id: "5555555555",
          name: "Family",
          privacy: "friends & family",
        }),
        "photo_6666666666.json": json({
          id: "6666666666",
          name: "Missing file",
        }),
        "photo_7777777777.json": json({ id: "7777777777", name: "A video" }),
        "account_profile.json": "{}",
      });
      await zip(photos1, {
        "golf-at-los-angeles_1111111111_o.jpg": red,
        "secret_4444444444_o.jpg": red,
      });
      await zip(photos2, {
        "IMG_1234_2222222222_o.jpg": blue,
        "DSC01234_3333333333_o.jpg": blue,
        "family_5555555555_o.jpg": red,
        "a-video_7777777777_o.mp4": "video",
      });

      const result = await run(account, photos1, photos2);
      expect(result.imported).toBe(3);

      const written = files();
      expect(written.filter((name) => name.endsWith(".mp4"))).toEqual([]);
      const posts = written.filter((name) => name.endsWith("post.txt"));
      expect(posts.length).toBe(3);

      const texts = await Promise.all(
        posts.map((name) => fs.readFile(path.join(output, name), "utf8"))
      );
      const golf = texts.find((text) => text.includes("Golf at Los Angeles"));
      expect(golf).toContain("# Golf at Los Angeles");
      expect(golf).toContain("Tags: golf, green, Trips");
      expect(golf).toContain("Date: 2010-03-07");
      expect(golf).toContain("Link: /photos/1111111111");
      expect(golf).toContain(
        "Flickr: https://www.flickr.com/photos/someone/1000000001/"
      );
      expect(golf).toContain("[course](https://example.com/)");
      expect(golf).toContain(
        "[On Flickr](https://www.flickr.com/photos/someone/1000000001/)"
      );
      expect(golf).toContain("![](");

      // A camera's title becomes a name from the description, not a title
      const pier = texts.find((text) =>
        text.includes("Sunset over the old pier")
      );
      expect(pier).not.toMatch(/^# /m);
      expect(posts.some((name) => /sunset-over-the-old-pier/i.test(name))).toBe(
        true
      );

      // An untitled photo with no description is Photo, and its album is a tag
      const plain = texts.find((text) => text.includes("Tags: Pier days"));
      expect(plain).toBeDefined();
      expect(posts.some((name) => /photo/i.test(name))).toBe(true);
    });

    it("fails when no photo is public", async function () {
      await zip(account, {
        "photo_1000000001.json": json({ id: "1000000001", privacy: "private" }),
      });
      await zip(photos1, { "x_1000000001_o.jpg": red });
      let error;
      try {
        await run(account, photos1);
      } catch (e) {
        error = e;
      }
      expect(error && error.message).toMatch(/no public photos/);
    });
  });
});
