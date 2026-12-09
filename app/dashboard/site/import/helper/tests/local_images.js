describe("import local images", function () {
  const fs = require("fs-extra");
  const sharp = require("sharp");
  const localImages = require("../local_images");

  let entry;

  afterEach(async function () {
    if (entry && entry.asset_directory) await fs.remove(entry.asset_directory);
  });

  it("leaves an entry without images as it was", async function () {
    entry = { html: "<p>Hi</p>" };
    expect(await localImages(entry)).toBe(entry);
    expect(entry).toEqual({ html: "<p>Hi</p>" });
  });

  it("writes only what the sandbox encoded, with names it chose", async function () {
    const png = await sharp({
      create: { width: 4, height: 4, channels: 3, background: "#00ff00" },
    })
      .png()
      .toBuffer();
    entry = {
      html: "<p>Caption</p>",
      images: [
        { name: "../../etc/pass wd.png", data: png },
        { name: "../../etc/pass wd.png", data: png },
        { name: "notes.txt", data: Buffer.from("not an image") },
      ],
    };

    await localImages(entry);

    expect(entry.images).toBeUndefined();
    expect(entry.html).toBe(
      '<p><img src="_etcpasswd.png"></p>\n<p><img src="_etcpasswd-2.png"></p>\n<p>Caption</p>'
    );
    expect((await fs.readdir(entry.asset_directory)).sort()).toEqual([
      "_etcpasswd-2.png",
      "_etcpasswd.png",
    ]);
    const written = await fs.readFile(
      entry.asset_directory + "/_etcpasswd.png"
    );
    expect((await sharp(written).metadata()).format).toBe("png");
  });

  it("puts an image where its marker was, in HTML and in Markdown", async function () {
    const png = await sharp({
      create: { width: 4, height: 4, channels: 3, background: "#0000ff" },
    })
      .png()
      .toBuffer();
    entry = {
      html: '<p>A <img src="../../media/1_1.png"> B</p><p><img alt="" src="../../media/gone.png"></p>',
      content:
        "Before ![a photo](dayone-moment://AB-12) after\n![](dayone-moment://CD)",
      images: [
        { name: "1_1.png", data: png, marker: "../../media/1_1.png" },
        { name: "gone.png", data: null, marker: "../../media/gone.png" },
        { name: "AB-12", data: png, marker: "dayone-moment://AB-12" },
        { name: "CD", data: Buffer.from("no"), marker: "dayone-moment://CD" },
        { name: "top.png", data: png },
      ],
    };

    await localImages(entry);

    expect(entry.html).toBe(
      '<p><img src="_top.png"></p>\n<p>A <img src="_1_1.png"> B</p><p></p>'
    );
    expect(entry.content).toBe("Before ![a photo](_AB-12.png) after\n");
    expect((await fs.readdir(entry.asset_directory)).sort()).toEqual([
      "_1_1.png",
      "_AB-12.png",
      "_top.png",
    ]);
  });
});
