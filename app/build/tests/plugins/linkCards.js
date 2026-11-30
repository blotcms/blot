const sharp = require("sharp");
const nock = require("nock");

describe("link cards plugin", function () {
  require("./util/setup")();

  beforeEach(function () {
    nock.cleanAll();
    nock.disableNetConnect();
    nock.enableNetConnect("127.0.0.1");
  });

  afterEach(function () {
    nock.cleanAll();
    nock.enableNetConnect();
  });

  it("fetches metadata and renders a compact card", async function () {
    const imageBuffer = await sharp({
      create: {
        width: 100,
        height: 100,
        channels: 3,
        background: { r: 180, g: 200, b: 220 },
      },
    })
      .png()
      .toBuffer();

    nock("https://example.com")
      .get("/post")
      .reply(
        200,
        `<!doctype html><html><head>
          <meta property="og:title" content="Example Page" />
          <meta property="og:description" content="An example description." />
          <meta property="og:image" content="/image.png" />
          <meta property="og:site_name" content="Example" />
        </head><body></body></html>`
      );

    nock("https://example.com")
      .get("/image.png")
      .reply(200, imageBuffer, { "Content-Type": "image/png" });

    const content = "[https://example.com/post](https://example.com/post)";
    const path = "/hello.txt";

    await this.blog.update({
      plugins: {
        ...this.blog.plugins,
        linkCards: { enabled: true, options: {} },
      },
    });
    await this.blog.write({ path, content });
    await this.blog.rebuild();

    const entry = await this.blog.check({ path });

    expect(entry.html).toContain(
      '<div class="link-card link-card--compact"><a class="link-card__anchor" href="https://example.com/post" rel="noopener noreferrer"><span class="link-card__thumbnail"><img src="'
    );

    expect(entry.html).toContain(
      '<span class="link-card__content"><span class="link-card__title">Example Page</span><span class="link-card__description">An example description.</span><span class="link-card__url"><span class="link-card__url-text">Example</span></span></span></a></div>'
    );
  });

  it("respects the selected large layout", async function () {
    const imageBuffer = await sharp({
      create: {
        width: 100,
        height: 100,
        channels: 3,
        background: { r: 180, g: 200, b: 220 },
      },
    })
      .png()
      .toBuffer();

    nock("https://example.com")
      .get("/large")
      .reply(
        200,
        `<!doctype html><html><head>
          <meta property="og:title" content="Large Layout" />
          <meta property="og:description" content="Rendered with the large layout." />
          <meta property="og:image" content="/image.png" />
          <meta property="og:site_name" content="Example" />
        </head><body></body></html>`
      );

    nock("https://example.com")
      .get("/image.png")
      .reply(200, imageBuffer, { "Content-Type": "image/png" });

    const content = "[https://example.com/large](https://example.com/large)";
    const path = "/large.txt";

    await this.blog.update({
      plugins: {
        ...this.blog.plugins,
        linkCards: {
          enabled: true,
          options: {
            layout: "large",
            layoutCompact: false,
            layoutLarge: true,
          },
        },
      },
    });

    await this.blog.write({ path, content });
    await this.blog.rebuild();

    const entry = await this.blog.check({ path });

    expect(entry.html).toContain(
      '<div class="link-card link-card--large"><a class="link-card__anchor" href="https://example.com/large" rel="noopener noreferrer"><span class="link-card__thumbnail">'
    );
    expect(entry.html).toContain(
      '<span class="link-card__content"><span class="link-card__title">Large Layout</span><span class="link-card__description">Rendered with the large layout.</span><span class="link-card__url"><span class="link-card__url-text">Example</span></span></span></a></div>'
    );
  });

  it("ignores unsafe image protocols", async function () {
    nock("https://example.com")
      .get("/unsafe")
      .reply(
        200,
        `<!doctype html><html><head>
          <meta property="og:title" content="Example Page" />
          <meta property="og:description" content="An example description." />
          <meta property="og:image" content="javascript:alert(1)" />
          <meta property="og:site_name" content="Example" />
        </head><body></body></html>`
      );

    const content = "[https://example.com/unsafe](https://example.com/unsafe)";
    const path = "/unsafe.txt";

    await this.blog.update({
      plugins: {
        ...this.blog.plugins,
        linkCards: {
          enabled: true,
          options: {
            layout: "compact",
            layoutCompact: true,
            layoutLarge: false,
          },
        },
      },
    });

    await this.blog.write({ path, content });
    await this.blog.rebuild();

    const entry = await this.blog.check({ path });

    expect(entry.html).toBe(
      '<div class="link-card link-card--compact"><a class="link-card__anchor" href="https://example.com/unsafe" rel="noopener noreferrer"><span class="link-card__content"><span class="link-card__title">Example Page</span><span class="link-card__description">An example description.</span><span class="link-card__url"><span class="link-card__url-text">Example</span></span></span></a></div>'
    );
    expect(entry.html).not.toContain("link-card__thumbnail");
    expect(entry.html).not.toContain("javascript:alert(1)");
  });

  it("leaves the link as it was when its page cannot be read", async function () {
    nock("https://example.com").get("/missing").reply(500);

    const content =
      "[https://example.com/missing](https://example.com/missing)";
    const path = "/missing.txt";

    await this.blog.update({
      plugins: {
        ...this.blog.plugins,
        linkCards: { enabled: true, options: {} },
      },
    });
    await this.blog.write({ path, content });
    await this.blog.rebuild();

    const entry = await this.blog.check({ path });

    expect(entry.html).not.toContain("link-card");
    expect(entry.html).toContain('href="https://example.com/missing"');
  });

  it("does not fetch an icon that failed again on the next build", async function () {
    nock("https://example.com")
      .get("/no-icon")
      .reply(
        200,
        `<!doctype html><html><head>
          <meta property="og:title" content="No Icon" />
          <link rel="icon" href="/icon.png" />
        </head><body></body></html>`
      );

    let iconRequests = 0;
    nock("https://example.com")
      .get("/icon.png")
      .times(2)
      .reply(function () {
        iconRequests++;
        return [200, "not an image", { "Content-Type": "image/png" }];
      });

    const content =
      "[https://example.com/no-icon](https://example.com/no-icon)";
    const path = "/no-icon.txt";

    await this.blog.update({
      plugins: {
        ...this.blog.plugins,
        linkCards: { enabled: true, options: {} },
      },
    });
    await this.blog.write({ path, content });
    await this.blog.rebuild();
    expect(iconRequests).toBe(1);

    await this.blog.rebuild();
    expect(iconRequests).toBe(1);

    const entry = await this.blog.check({ path });
    expect(entry.html).toContain(
      '<span class="link-card__title">No Icon</span>'
    );
    expect(entry.html).not.toContain("link-card__icon");
  });

  it("is enabled by default for new blogs", function () {
    const { defaultList } = require("build/plugins");
    expect(defaultList.linkCards.enabled).toBe(true);
  });

  it("renders a clean branded card for a public Google Doc", async function () {
    nock("https://docs.google.com")
      .get("/document/d/abc123/edit")
      .reply(
        200,
        `<!doctype html><html><head><title>Quarterly Plan - Google Docs</title></head><body></body></html>`
      );

    const href = "https://docs.google.com/document/d/abc123/edit";
    const path = "/gdoc.txt";

    await this.blog.update({
      plugins: {
        ...this.blog.plugins,
        linkCards: { enabled: true, options: {} },
      },
    });
    await this.blog.write({ path, content: `[${href}](${href})` });
    await this.blog.rebuild();

    const entry = await this.blog.check({ path });

    expect(entry.html).toBe(
      '<div class="link-card link-card--compact"><a class="link-card__anchor" href="https://docs.google.com/document/d/abc123/edit" rel="noopener noreferrer"><span class="link-card__content"><span class="link-card__title">Quarterly Plan</span><span class="link-card__url"><span class="link-card__url-text">Google Docs</span></span></span></a></div>'
    );
    expect(entry.html).not.toContain("link-card__thumbnail");
  });

  it("does not scrape a Google sign-in wall for a private Doc", async function () {
    nock("https://docs.google.com")
      .get("/spreadsheets/d/secret/edit")
      .reply(
        200,
        `<!doctype html><html><head><title>Sign in - Google Accounts</title></head><body></body></html>`
      );

    const href = "https://docs.google.com/spreadsheets/d/secret/edit";
    const path = "/private-sheet.txt";

    await this.blog.update({
      plugins: {
        ...this.blog.plugins,
        linkCards: { enabled: true, options: {} },
      },
    });
    await this.blog.write({ path, content: `[${href}](${href})` });
    await this.blog.rebuild();

    const entry = await this.blog.check({ path });

    expect(entry.html).toContain(
      '<span class="link-card__title">Google Sheets</span>'
    );
    expect(entry.html).not.toContain("Sign in");
  });

  describe("URL guards", function () {
    const cheerio = require("cheerio");
    const {
      shouldTransform,
      buildCardHTML,
    } = require("build/plugins/linkCards/dom");
    const { extract } = require("sandbox/jobs/html");

    function node(html) {
      const $ = cheerio.load(html, null, false);
      return { $, el: $("a")[0] };
    }

    function anchor(href) {
      return node(`<p><a href="${href}">${href}</a></p>`);
    }

    it("does not transform a link that carries credentials", function () {
      const { $, el } = anchor("https://user:pass@example.com/secret");
      expect(shouldTransform($, el, { domain: "blog.example" })).toBe(false);
    });

    it("still transforms an ordinary external link", function () {
      const { $, el } = anchor("https://example.com/post");
      expect(shouldTransform($, el, { domain: "blog.example" })).toBe(true);
    });

    it("transforms a link that is the whole content of a list item", function () {
      const { $, el } = node(
        `<ul><li><a href="https://example.com/x">https://example.com/x</a></li></ul>`
      );
      expect(shouldTransform($, el, { domain: "blog.example" })).toBe(true);
    });

    it("does not swallow an image beside the link", function () {
      const { $, el } = node(
        `<p><a href="https://example.com/x">https://example.com/x</a> <img src="photo.jpg"></p>`
      );
      expect(shouldTransform($, el, { domain: "blog.example" })).toBe(false);

      const item = node(
        `<ul><li><a href="https://example.com/x">https://example.com/x</a><img src="photo.jpg"></li></ul>`
      );
      expect(shouldTransform(item.$, item.el, { domain: "blog.example" })).toBe(
        false
      );
    });

    it("transforms a link wrapped in emphasis", function () {
      const { $, el } = node(
        `<p><strong><a href="https://example.com/x">https://example.com/x</a></strong></p>`
      );
      expect(shouldTransform($, el, { domain: "blog.example" })).toBe(true);
    });

    it("does not turn a bare link in a heading into a card", function () {
      const { $, el } = node(
        `<h1><a href="https://example.com/x">https://example.com/x</a></h1>`
      );
      expect(shouldTransform($, el, { domain: "blog.example" })).toBe(false);
    });

    it('carries target="_blank" onto the card anchor', function () {
      const html = buildCardHTML(
        "https://example.com/x",
        { title: "T", siteName: "example.com" },
        "compact",
        { target: "_blank" }
      );
      expect(html).toContain(
        '<a class="link-card__anchor" href="https://example.com/x" target="_blank" rel="noopener noreferrer">'
      );
    });

    it("drops credentialed and non-http(s) image and icon URLs", function () {
      const page = (image, icon) =>
        `<html><head><meta property="og:title" content="T">` +
        `<meta property="og:image" content="${image}">` +
        `<link rel="icon" href="${icon}"></head></html>`;

      expect(
        extract(
          "link-card",
          page("https://user:pass@cdn.example/og.png", "javascript:alert(1)"),
          "https://example.com/post"
        )
      ).toEqual({ title: "T" });
    });

    it("resolves relative URLs against the page's URL", function () {
      const found = extract(
        "link-card",
        `<html><head><title> A   page </title>
          <meta property="og:image" content="/og.png">
          <link rel="icon" href="/favicon-16.png" sizes="16x16">
          <link rel="apple-touch-icon" href="touch.png">
        </head></html>`,
        "https://example.com/blog/post"
      );

      expect(found).toEqual({
        title: "A page",
        documentTitle: "A page",
        image: "https://example.com/og.png",
        icon: "https://example.com/blog/touch.png",
      });
    });
  });
});
