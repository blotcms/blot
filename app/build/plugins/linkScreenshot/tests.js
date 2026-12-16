describe("linkScreenshot plugin", function () {
  const cheerio = require("cheerio");
  const screenshotPath = require.resolve("../../../helper/screenshot");
  const pluginPath = require.resolve("./index.js");

  const opts = { blogID: "blog_test", path: "/bookmark.webloc" };

  // Builds a cheerio doc holding a single bookmark link, the shape the
  // webloc converter produces before this plugin runs.
  const doc = (href) =>
    cheerio.load(`<p><a class="bookmark" href="${href}">Example</a></p>`);

  let calls;
  let optionsSeen;
  let render;

  beforeEach(function () {
    calls = [];
    optionsSeen = [];

    // Stub helper/screenshot in require's cache before (re-)requiring the
    // plugin, so we can assert exactly which URLs this plugin hands to the
    // screenshot service - which is the thing the checks below exist to
    // gate. Without this, a test that only checks "no wrapper was added to
    // the HTML" would pass just as happily against a plugin that rejected
    // every URL, including URLs that should be allowed through.
    delete require.cache[pluginPath];
    delete require.cache[screenshotPath];
    require.cache[screenshotPath] = {
      id: screenshotPath,
      filename: screenshotPath,
      loaded: true,
      exports: Object.assign(
        function (site, path, options) {
          calls.push(site);
          optionsSeen.push(options);
          return Promise.reject(new Error("stub: no real screenshot in tests"));
        },
        {
          restart: function () {},
          shutdown: function () {},
          failureKind: () => null,
        }
      ),
    };

    render = require("./index.js").render;
  });

  afterEach(function () {
    delete require.cache[pluginPath];
    delete require.cache[screenshotPath];
  });

  it("hands a plain https URL to the screenshot service", async function () {
    const href = "https://example.com/";

    await render(doc(href), opts);

    expect(calls).toEqual([href]);
  });

  it("marks the screenshot untrusted so it must run in the sandbox", async function () {
    const href = "https://example.com/";

    await render(doc(href), opts);

    expect(optionsSeen.length).toBe(1);
    expect(optionsSeen[0].untrusted).toBe(true);
  });

  // A URL this plugin must refuse to hand to the screenshot service.
  const refused = [
    "javascript:alert(1)",
    "file:///etc/passwd",
    "ftp://example.com/x",
    "http://user:secret@example.com/",
    "https://:secret@example.com/",
    "not-a-url",
  ];

  refused.forEach((href) => {
    it("refuses " + href, async function () {
      const $ = doc(href);

      await render($, opts);

      expect(calls).toEqual([]);
      // The link is left untouched - no screenshot wrapper was added.
      expect($.html()).not.toContain("bookmark-container");
      expect($.html()).not.toContain("bookmark-screenshot");
    });
  });

  // Deliberately NOT in `refused`: this plugin only checks protocol and
  // credentials, so a plain http(s) URL pointing at the cloud metadata
  // address is handed to the screenshot service same as any other. It's
  // the browser jail's egress filter (proxy/unit/sandbox/egress.nft) that has
  // to reject this one, not this layer - see app/sandbox/README.md.
  it("passes the metadata address through - it's the sandbox's job to block it", async function () {
    const href = "http://169.254.169.254/latest/meta-data/";

    await render(doc(href), opts);

    expect(calls).toEqual([href]);
  });

  it("does nothing when there is no href", async function () {
    const $ = cheerio.load(`<p><a class="bookmark">Example</a></p>`);

    await render($, opts);

    expect(calls).toEqual([]);
    expect($.html()).not.toContain("bookmark-container");
  });

  it("does nothing for a non-webloc path", async function () {
    const $ = doc("https://example.com/");

    await render($, { blogID: "blog_test", path: "/note.txt" });

    expect(calls).toEqual([]);
    expect($.html()).not.toContain("bookmark-container");
  });
});

describe("linkScreenshot plugin, on rebuilds", function () {
  global.test.blog();

  const cheerio = require("cheerio");
  const fs = require("fs-extra");
  const s3 = require("../../../storage/s3");
  const client = require("../../../models/client");
  const realScreenshot = require("../../../helper/screenshot");
  const screenshotPath = require.resolve("../../../helper/screenshot");
  const pluginPath = require.resolve("./index.js");

  const doc = (href) =>
    cheerio.load(`<p><a class="bookmark" href="${href}">Example</a></p>`);
  const srcOf = ($) => $("img").attr("src");

  let taken;
  let failWith;
  let render;

  // A screenshot service that writes a file where it's asked to, or fails
  // with failWith when that is set
  beforeEach(function () {
    taken = [];
    failWith = null;
    delete require.cache[pluginPath];
    require.cache[screenshotPath] = {
      id: screenshotPath,
      filename: screenshotPath,
      loaded: true,
      exports: Object.assign(
        async function (site, path) {
          taken.push(site);
          if (failWith) throw failWith;
          await fs.outputFile(path, "png for " + site);
        },
        {
          restart: function () {},
          shutdown: function () {},
          failureKind: realScreenshot.failureKind,
        }
      ),
    };
    render = require("./index.js").render;
  });

  afterEach(function () {
    delete require.cache[pluginPath];
    delete require.cache[screenshotPath];
  });

  const build = async (blogID, href) => {
    const $ = doc(href);
    await render($, { blogID, path: "/bookmark.webloc" });
    return $;
  };

  it("reuses the link's screenshot rather than taking another", async function () {
    const first = await build(this.blog.id, "https://example.com/");
    const second = await build(this.blog.id, "https://example.com/");

    expect(taken).toEqual(["https://example.com/"]);
    expect(srcOf(first)).toContain("/_bookmark_screenshots/");
    expect(srcOf(second)).toBe(srcOf(first));
  });

  it("asks the bucket about an existing screenshot once, not on every build", async function () {
    // The first build finds none and takes one; the second finds it, and
    // that yes is remembered
    await build(this.blog.id, "https://example.com/");
    await build(this.blog.id, "https://example.com/");

    spyOn(s3, "head").and.callThrough();

    await build(this.blog.id, "https://example.com/");
    await build(this.blog.id, "https://example.com/");

    expect(s3.head).not.toHaveBeenCalled();
    expect(taken.length).toBe(1);
  });

  it("takes one per link", async function () {
    const a = await build(this.blog.id, "https://example.com/a");
    const b = await build(this.blog.id, "https://example.com/b");

    expect(taken).toEqual(["https://example.com/a", "https://example.com/b"]);
    expect(srcOf(a)).not.toBe(srcOf(b));
  });

  describe("a failed screenshot", function () {
    const href = "https://dead.example/";
    const key = () =>
      "screenshot:failed:" +
      require("crypto")
        .createHash("sha256")
        .update(href)
        .digest("hex")
        .slice(0, 32);

    beforeEach(async function () {
      await client.del(key());
    });

    afterEach(async function () {
      await client.del(key());
    });

    it("is remembered when permanent, so the link isn't tried again", async function () {
      failWith = new Error(
        "Failed after 1 attempts. Last error: net::ERR_NAME_NOT_RESOLVED at " +
          href
      );

      await build(this.blog.id, href);
      await build(this.blog.id, href);

      expect(taken).toEqual([href]);
      expect(await client.ttl(key())).toBeGreaterThan(60 * 60 * 24);
    });

    it("is remembered for a shorter time when the page timed out", async function () {
      // As screenshot() throws it, wrapped by helper/screenshot/retry.js
      failWith = new Error(
        "Failed after 1 attempts. Last error: Navigation timeout of 10000 ms exceeded"
      );

      await build(this.blog.id, href);
      await build(this.blog.id, href);

      expect(taken).toEqual([href]);
      const ttl = await client.ttl(key());
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(60 * 60);
    });

    it("is not remembered when the failure was Blot's own", async function () {
      failWith = new Error("The sandbox is busy");

      await build(this.blog.id, href);
      await build(this.blog.id, href);

      expect(taken).toEqual([href, href]);
      expect(await client.exists(key())).toBe(0);
    });
  });
});
