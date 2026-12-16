describe("scripts/entry/mark-zoom-images", function () {
  const client = require("../../../app/models/client");
  const codec = require("../../../app/models/entry/codec");
  const entryKey = require("../../../app/models/entry/key").entry;
  const markZoomImages = require("../mark-zoom-images");
  const markImages = markZoomImages.markImages;

  global.test.blog();

  beforeEach(function () {
    spyOn(console, "log");
  });

  const wide = '<img src="https://example.com/a.jpg" width="900">';
  const narrow = '<img src="https://example.com/b.jpg" width="100">';
  const linked =
    '<a href="/x"><img src="https://example.com/c.jpg" width="900"></a>';
  const words = "<p>" + "Some words in a post. ".repeat(10) + "</p>";

  function stored(path, html, fields) {
    return codec.encode(
      Object.assign(
        {
          id: path,
          path: path,
          html: "<h1>Title</h1>" + html,
          body: html,
          teaser: "<h1>Title</h1>" + html,
          teaserBody: html,
          deleted: false,
        },
        fields
      )
    );
  }

  async function store(blogID, path, value, ttl) {
    await client.set(entryKey(blogID, path), value);
    if (ttl) await client.expire(entryKey(blogID, path), ttl);
  }

  async function read(blogID, path) {
    return codec.decode(await client.get(entryKey(blogID, path)));
  }

  it("inserts the mark into each image the build would mark, and nothing else", function () {
    const html = "<p>" + wide + narrow + "</p>" + linked;

    expect(markImages(html)).toEqual(
      "<p>" +
        wide.replace("<img", '<img data-action="zoom"') +
        narrow +
        "</p>" +
        linked
    );
  });

  it("leaves HTML without zoomable images exactly as it is", function () {
    expect(markImages(words)).toBe(words);
    expect(markImages(words + narrow)).toBe(words + narrow);
    const marked = wide.replace("<img", '<img data-action="zoom"');
    expect(markImages(marked)).toBe(marked);
  });

  it("gives up when an <img tag can't be matched to an image", function () {
    expect(markImages("<!-- " + wide + " -->" + wide)).toBeNull();
  });

  it("marks stored entries, skips deleted ones, and is safe to run again", async function () {
    const blogID = this.blog.id;
    const html = words + "<p>" + wide + "</p>" + words;

    await store(blogID, "/post.txt", stored("/post.txt", html));
    await store(blogID, "/plain.txt", stored("/plain.txt", words));
    await store(
      blogID,
      "/deleted.txt",
      stored("/deleted.txt", html, { deleted: true }),
      1000
    );

    const dryRun = await markZoomImages({ identifier: blogID });

    expect(dryRun.marked).toEqual(1);
    expect(dryRun.written).toEqual(0);
    expect((await read(blogID, "/post.txt")).html).not.toContain("data-action");

    const applied = await markZoomImages({ identifier: blogID, apply: true });

    expect(applied.written).toEqual(1);

    const post = await read(blogID, "/post.txt");

    for (const field of ["html", "body", "teaser", "teaserBody"]) {
      expect(post[field].match(/data-action="zoom"/g).length).toEqual(1);
    }

    expect(post.body).toEqual(post.html.slice("<h1>Title</h1>".length));
    expect((await read(blogID, "/plain.txt")).html).toEqual(
      "<h1>Title</h1>" + words
    );
    expect((await read(blogID, "/deleted.txt")).html).not.toContain(
      "data-action"
    );

    const again = await markZoomImages({ identifier: blogID, apply: true });

    expect(again.marked).toEqual(0);
  });
});
