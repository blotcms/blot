describe("models/discover", function () {
  const sharp = require("sharp");
  const config = require("../../../config");
  const Blog = require("../../blog");
  const Entry = require("../../entry");
  const assets = require("../../../storage/assets");
  const Discover = require("..");

  global.test.blog();

  async function image(blogID, rel) {
    const data = await sharp({
      create: {
        width: 1600,
        height: 1000,
        channels: 3,
        background: "#336699",
      },
    })
      .jpeg()
      .toBuffer();

    await assets.write(blogID, rel, data);

    return config.cdn.origin + "/" + blogID + "/" + rel;
  }

  async function entry(blogID, path, overrides = {}) {
    const now = Date.now();

    await Entry.set(
      blogID,
      path,
      Object.assign(
        {
          id: path,
          guid: path + ":guid",
          url: "",
          permalink: "",
          title: "A post",
          titleTag: "<h1>A post</h1>",
          body: "<p>Words about things.</p>",
          summary: "Words about things.",
          teaser: "",
          teaserBody: "",
          more: false,
          html: "<h1>A post</h1><p>Words about things.</p>",
          slug: path.slice(1).replace(/\W/g, "-"),
          name: path.slice(1),
          path,
          size: 0,
          tags: [],
          dependencies: [],
          backlinks: [],
          internalLinks: [],
          menu: false,
          page: false,
          deleted: false,
          draft: false,
          scheduled: false,
          thumbnail: {},
          dateStamp: now,
          created: now,
          updated: now,
          metadata: {},
          exif: {},
        },
        overrides
      )
    );

    return Entry.get(blogID, path);
  }

  beforeEach(async function () {
    await Blog.set(this.blog.id, { includeInDiscover: true });
  });

  it("shows the last week as time ago and older dates in full", function () {
    const { formatDate } = require("../list");
    const now = Date.UTC(2026, 10, 19, 12);
    const hour = 60 * 60 * 1000;

    expect(formatDate(now - 20 * 1000, "UTC", now)).toBe("1 minute ago");
    expect(formatDate(now - 0.5 * hour, "UTC", now)).toBe("30 minutes ago");
    expect(formatDate(now - 1 * hour, "UTC", now)).toBe("1 hour ago");
    expect(formatDate(now - 4 * hour, "UTC", now)).toBe("4 hours ago");
    expect(formatDate(now - 25 * hour, "UTC", now)).toBe("1 day ago");
    expect(formatDate(now - 3 * 24 * hour, "UTC", now)).toBe("3 days ago");
    expect(formatDate(now - 6 * 24 * hour, "UTC", now)).toBe("6 days ago");
    expect(formatDate(now - 7 * 24 * hour, "UTC", now)).toBe("12 Nov 2026");
    expect(formatDate(now - 400 * 24 * hour, "UTC", now)).toBe("15 Oct 2025");
  });

  it("uses a token once, and reading it does not use it up", async function () {
    const token = await Discover.token.create(this.blog.id, "/a.txt");

    expect(await Discover.token.read(token)).toEqual({
      blogID: this.blog.id,
      entryID: "/a.txt",
    });
    expect(await Discover.token.read(token)).not.toBe(null);
    expect(await Discover.token.consume(token)).not.toBe(null);
    expect(await Discover.token.consume(token)).toBe(null);
    expect(await Discover.token.read(token)).toBe(null);
    expect(await Discover.token.read("../not-a-token")).toBe(null);
  });

  it("offers only the blog's own images from the CDN", async function () {
    const src = config.cdn.origin + "/" + this.blog.id + "/_image_cache/a.jpg";
    const other = config.cdn.origin + "/blog_other/_image_cache/b.jpg";

    const candidates = Discover.photos.candidates(this.blog.id, {
      html: `<img src="${src}"><img src="${src}"><img src="${other}"><img src="https://example.com/c.jpg">`,
    });

    expect(candidates).toEqual(["_image_cache/a.jpg"]);
  });

  it("lists an added post with its photo, and hides it while the site is excluded", async function () {
    const blogID = this.blog.id;
    const src = await image(blogID, "_image_cache/one.jpg");
    const post = await entry(blogID, "/one.txt", {
      html: `<p>Hello</p><img src="${src}">`,
    });

    const id = Discover.postID(blogID, post.id);
    const photos = await Discover.photos.derive(blogID, id, [
      "_image_cache/one.jpg",
    ]);

    expect(photos[0].width).toBe(1200);
    expect(await assets.exists(blogID, photos[0].path)).toBe(true);

    await Discover.add(blogID, post.id, photos);

    let { posts, next } = await Discover.list();
    expect(posts.length).toBe(1);
    expect(posts[0].title).toBe("A post");
    expect(posts[0].url).toContain(post.url);
    expect(posts[0].photos.length).toBe(1);
    expect(next).toBe(null);

    await Blog.set(blogID, { includeInDiscover: false });
    ({ posts } = await Discover.list());
    expect(posts).toEqual([]);

    ({ posts } = await Discover.list({ all: true }));
    expect(posts[0].hidden).toBe("The site has turned off Discover");

    await Blog.set(blogID, { includeInDiscover: true });
    ({ posts } = await Discover.list());
    expect(posts.length).toBe(1);
  });

  it("shows the posts of a site made before the Discover setting", async function () {
    const client = require("../../client");
    const key = require("../../blog/key");
    const blogID = this.blog.id;
    const post = await entry(blogID, "/old.txt", { html: "<p>Hello</p>" });

    await Discover.add(blogID, post.id, []);
    await client.hDel(key.info(blogID), "includeInDiscover");

    expect((await Blog.get({ id: blogID })).includeInDiscover).toBe(undefined);
    const { posts } = await Discover.list();
    expect(posts.length).toBe(1);
  });

  it("offers a photo from the blog's folder, such as an image post's, and shows it", async function () {
    const folder = require("../../../storage/folder");
    const blogID = this.blog.id;
    const data = await sharp({
      create: { width: 1600, height: 1000, channels: 3, background: "#996633" },
    })
      .jpeg()
      .toBuffer();

    await folder.write(blogID, "/Posts/[Diary]/Hüehner im Stau.JPG", data);

    const path = "/Posts/%5BDiary%5D/H%C3%BCehner%20im%20Stau.JPG";
    const source = blogID + "/folder/v-1a2b3c4d" + path;
    const post = await entry(blogID, "/Posts/[Diary]/Hüehner im Stau.JPG", {
      html: `<img src="%%BLOT_CDN%%/${source}" alt="">`,
    });

    expect(Discover.photos.candidates(blogID, post)).toEqual([source]);
    expect(Discover.photos.url(blogID, source)).toBe(
      config.cdn.origin + "/" + source
    );

    // A post built before #2695 has the older form of the link
    expect(
      Discover.photos.candidates(blogID, {
        html: `<img src="%%BLOT_CDN%%/folder/v-1a2b3c4d/${blogID}${path}">`,
      })
    ).toEqual([source]);

    // Another blog's folder file, or one climbing out of the folder, is not
    expect(
      Discover.photos.candidates(blogID, {
        html: `<img src="%%BLOT_CDN%%/blog_other/folder/v-1a2b3c4d/a.jpg"><img src="%%BLOT_CDN%%/${blogID}/folder/v-1a2b3c4d/%2E%2E/b.jpg">`,
      })
    ).toEqual([]);

    // Nor is an image missing from the folder, which folderAssets bakes as
    // v-pending
    expect(
      Discover.photos.candidates(blogID, {
        html: `<img src="%%BLOT_CDN%%/${blogID}/folder/v-pending/missing.jpg">`,
      })
    ).toEqual([]);

    expect(await Discover.photos.exists(blogID, source)).toBe(true);
    expect(
      await Discover.photos.exists(blogID, blogID + "/folder/v-1/gone.jpg")
    ).toBe(false);

    const id = Discover.postID(blogID, post.id);
    const photos = await Discover.photos.derive(blogID, id, [source]);

    expect(photos[0].width).toBe(1200);
    expect(await assets.exists(blogID, photos[0].path)).toBe(true);

    await Discover.add(blogID, post.id, photos);

    const { posts } = await Discover.list();
    expect(posts[0].photos.length).toBe(1);
  });

  it("hides a post whose chosen photos were removed from it", async function () {
    const blogID = this.blog.id;
    const src = await image(blogID, "_image_cache/two.jpg");
    const post = await entry(blogID, "/two.txt", {
      html: `<img src="${src}">`,
    });
    const id = Discover.postID(blogID, post.id);

    await Discover.add(
      blogID,
      post.id,
      await Discover.photos.derive(blogID, id, ["_image_cache/two.jpg"])
    );

    await entry(blogID, "/two.txt", { html: "<p>No photo now</p>" });

    expect((await Discover.list()).posts).toEqual([]);
  });

  it("shows the card's own text in place of the post's, and keeps it when re-added", async function () {
    const blogID = this.blog.id;
    const src = await image(blogID, "_image_cache/three.jpg");
    const post = await entry(blogID, "/three.txt", {
      html: `<p>The post's own words</p><img src="${src}">`,
    });
    const id = Discover.postID(blogID, post.id);
    const derive = () =>
      Discover.photos.derive(blogID, id, ["_image_cache/three.jpg"]);

    await Discover.add(blogID, post.id, await derive());
    expect((await Discover.list()).posts[0].text).toEqual([]);

    await Discover.setText(id, "  Written   for the card ");
    expect((await Discover.list()).posts[0].text).toEqual([
      "Written for the card",
    ]);

    await Discover.setText(id, "One\nparagraph.\n \n\nAnother one.");
    expect((await Discover.list()).posts[0].text).toEqual([
      "One paragraph.",
      "Another one.",
    ]);

    await Discover.setText(id, "  Written   for the card ");
    expect((await Discover.list()).posts[0].ownText).toBe(true);

    await Discover.add(blogID, post.id, await derive());
    expect((await Discover.list()).posts[0].text).toEqual([
      "Written for the card",
    ]);

    await Discover.setText(id, "");
    expect((await Discover.get(id)).text).toBe("");
    expect((await Discover.list()).posts[0].text).toEqual([]);

    expect(await Discover.setText("0123456789abcdef0123", "x")).toBe(null);
  });

  it("shows a post without photos as a text card and drops deleted posts", async function () {
    const blogID = this.blog.id;
    const post = await entry(blogID, "/text.txt");

    await Discover.add(blogID, post.id, []);

    let { posts } = await Discover.list();
    expect(posts[0].photos).toEqual([]);
    expect(posts[0].excerpt).toBe("Words about things.");

    await entry(blogID, "/text.txt", { deleted: true });
    ({ posts } = await Discover.list());
    expect(posts).toEqual([]);
  });

  it("pages newest first", async function () {
    const blogID = this.blog.id;

    for (const name of ["a", "b", "c"]) {
      const post = await entry(blogID, "/" + name + ".txt", { title: name });
      await Discover.add(blogID, post.id, []);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const first = await Discover.list({ limit: 2 });
    expect(first.posts.map((post) => post.title)).toEqual(["c", "b"]);
    expect(first.next).not.toBe(null);

    const second = await Discover.list({ limit: 2, before: first.next });
    expect(second.posts.map((post) => post.title)).toEqual(["a"]);
    expect(second.next).toBe(null);
  });

  it("places a screenshot of a site below a post, dated when it was added, and removes it with the blog's posts", async function () {
    const blogID = this.blog.id;
    const data = await sharp({
      create: {
        width: 2520,
        height: 1556,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    })
      .png()
      .toBuffer();

    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();

    for (const [name, age] of [
      ["new", 0],
      ["old", 2 * day],
    ]) {
      const post = await entry(blogID, "/" + name + ".txt", {
        title: name,
        dateStamp: now - age,
      });
      await Discover.add(blogID, post.id, []);
    }

    const score = await Discover.scoreBelow(
      Discover.postID(blogID, "/new.txt")
    );
    expect(Number.isInteger(score)).toBe(true);

    const shot = await Discover.addScreenshot(blogID, data, { score });
    expect(shot.type).toBe("screenshot");
    expect(shot.photos[0].width).toBe(1200);
    expect(await assets.exists(blogID, shot.photos[0].path)).toBe(true);

    // A transparent page background comes out white, not black
    const { dominant } = await sharp(
      await assets.read(blogID, shot.photos[0].path)
    ).stats();
    expect(dominant.r).toBeGreaterThan(240);

    await Discover.setText(shot.id, "A lovely site.");

    const { posts } = await Discover.list();
    expect(posts.map((post) => post.title)).toEqual([
      "new",
      posts[1].site.name,
      "old",
    ]);
    expect(posts[1].screenshot).toBe(true);
    // Dated when the maintainer added it, just now
    expect(posts[1].date).toBe("1 minute ago");
    expect(posts[1].datetime).not.toBe("");
    expect(posts[1].url).toBe(posts[1].site.url);
    expect(posts[1].text).toEqual(["A lovely site."]);

    // Paging stops between the post and the screenshot without losing either
    const first = await Discover.list({ limit: 1 });
    const rest = await Discover.list({ before: first.next });
    expect(rest.posts.map((post) => post.id)).toEqual([
      shot.id,
      Discover.postID(blogID, "/old.txt"),
    ]);

    // A newer screenshot replaces it and leaves the posts alone
    const newer = await Discover.addScreenshot(blogID, data);
    expect(await Discover.removeOtherScreenshots(blogID, newer.id)).toEqual([
      shot.id,
    ]);
    expect(await assets.exists(blogID, shot.photos[0].path)).toBe(false);
    expect((await Discover.list()).posts.map((post) => post.id)).toEqual([
      newer.id,
      Discover.postID(blogID, "/new.txt"),
      Discover.postID(blogID, "/old.txt"),
    ]);

    await Blog.set(blogID, { includeInDiscover: false });
    expect((await Discover.list()).posts).toEqual([]);

    expect(await Discover.removeBlog(blogID)).toBe(3);
    expect(await assets.exists(blogID, newer.photos[0].path)).toBe(false);
  });

  it("lists the posts most recently added first for the feed, whatever their dates", async function () {
    const client = require("../../client");
    const key = require("../key");
    const blogID = this.blog.id;
    const day = 24 * 60 * 60 * 1000;

    // Each was published before the one added ahead of it
    for (const [index, title] of ["first", "second", "third"].entries()) {
      const path = "/" + title + ".txt";
      const dateStamp = Date.now() - (index + 1) * day;
      const post = await entry(blogID, path, { title, dateStamp });
      const { id } = await Discover.add(blogID, post.id, []);
      await client.hSet(key.post(id), "added", String(1000 + index));
    }

    const titles = async (limit) =>
      (await Discover.recent(limit)).map((post) => post.title);

    expect(await titles(10)).toEqual(["third", "second", "first"]);
    expect(await titles(2)).toEqual(["third", "second"]);

    // A hidden post makes room for the next one down
    await entry(blogID, "/third.txt", { title: "third", draft: true });
    expect(await titles(2)).toEqual(["second", "first"]);

    await Blog.set(blogID, { includeInDiscover: false });
    expect(await titles(2)).toEqual([]);
  });

  it("removes a post with its photos, and all of a blog's posts", async function () {
    const blogID = this.blog.id;
    await image(blogID, "_image_cache/three.jpg");
    const post = await entry(blogID, "/three.txt");
    const id = Discover.postID(blogID, post.id);
    const photos = await Discover.photos.derive(blogID, id, [
      "_image_cache/three.jpg",
    ]);

    await Discover.add(blogID, post.id, photos);
    expect(await Discover.has(blogID, post.id)).toBe(true);

    expect(await Discover.remove(id)).toBe(true);
    expect(await Discover.has(blogID, post.id)).toBe(false);
    expect(await assets.exists(blogID, photos[0].path)).toBe(false);

    await Discover.add(blogID, post.id, []);
    expect(await Discover.removeBlog(blogID)).toBe(1);
    expect((await Discover.list({ all: true })).posts).toEqual([]);
  });
});
