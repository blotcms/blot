describe("render middleware", function () {
  require("../../tests/util/setup")();
  const config = require("../../../config");

  // it("should handle errors in retrieving the full view", function() {

  // });

  // it("should handle non-existing views", function() {

  // });

  it("rewrites CDN links to http for requests served over http", async function () {
    // forceSSL defaults to true, and vhosts.js redirects any plain-http
    // request to https before it reaches this middleware - disable it so
    // the request actually reaches the CDN-link rewrite branch below.
    await this.blog.update({ forceSSL: false });
    await this.template({ "entries.html": "{{{cdn}}}" });

    const res = await this.get("/", {
      headers: { "x-forwarded-proto": "http" },
    });
    const body = await res.text();

    expect(res.status).toEqual(200);
    expect(body).toEqual(config.cdn.origin.split("https://").join("http://"));
  });

  it("serves rendered HTML as plain text for output=true on preview hosts only", async function () {
    await this.template({
      "entries.html": "<html><body><b>Hello</b></body></html>",
    });

    const previewHost = `${config.protocol}preview-of-my-local-on-${this.blog.handle}.${config.host}`;

    const preview = await this.fetch(previewHost + "/?output=true");
    expect(preview.headers.get("content-type")).toContain("text/plain");
    expect(await preview.text()).toEqual(
      "<html><body><b>Hello</b></body></html>"
    );

    const live = await this.get("/?output=true");
    expect(live.headers.get("content-type")).toContain("text/html");
  });

  it("leaves CDN links as https for requests served over https", async function () {
    await this.template({ "entries.html": "{{{cdn}}}" });

    const body = await this.text("/");

    expect(body).toEqual(config.cdn.origin);
  });

  it("gives templates the sitemap's URL and the site's time zone", async function () {
    await this.template({ "entries.html": "{{{sitemapURL}}} {{{timezone}}}" });

    expect(await this.text("/")).toEqual(`/sitemap.xml ${this.blog.timeZone}`);
  });

  it("sends json when the query string debug or json is present", async function () {
    await this.write({
      path: "/a.txt",
      content: "Link: /foo\n\nHello, world!",
    });
    await this.template({
      "entry.html": `Entry`,
    });

    const res = await this.get("/foo?json=true");
    const body = await res.json();

    expect(res.status).toEqual(200);
    console.log(body);
    // expect body to be a json object
    expect(body.entry.path).toEqual("/a.txt");
    expect(body.feedURL).toEqual("/feed.rss");
    expect(body.handle).toEqual(this.blog.handle);
    expect(body.cacheID).toEqual(jasmine.any(Number));
  });

  it("resolves %%BLOT_CDN%% tokens baked into entry.html before sending debug/json output", async function () {
    const BLOT_CDN_TOKEN = require("../replaceFolderLinks/cdnToken");

    await this.write({ path: "/photo.jpg", content: "fake image data" });
    await this.write({
      path: "/b.txt",
      content: "Link: /photo-post\n\n![Image](photo.jpg)\n\nHello, world!",
    });
    await this.template({
      "entry.html": `Entry`,
    });

    const res = await this.get("/photo-post?json=true");
    const body = await res.json();

    expect(res.status).toEqual(200);
    expect(body.entry.path).toEqual("/b.txt");
    // app/build/plugins/folderAssets bakes the img src into a
    // %%BLOT_CDN%%-prefixed, versioned URL at build time - this endpoint
    // must resolve that token the same way the main render path does,
    // rather than leaking the raw placeholder to the client.
    expect(JSON.stringify(body)).not.toContain(BLOT_CDN_TOKEN);
    expect(body.entry.html).toContain(config.cdn.origin);
  });

  describe("live reload on a preview", function () {
    const SCRIPT = "/__blot/preview/reload";

    beforeEach(function () {
      this.preview = async (view) => {
        await this.template({ "entries.html": view });
        const res = await this.fetch(
          `${config.protocol}preview-of-my-local-on-${this.blog.handle}.${config.host}`
        );
        return res.text();
      };
    });

    it("leaves a </body> inside a script alone, and window.onload", async function () {
      const script = '<script>var end = "</body>";</script>';
      const body = await this.preview("<body>" + script + "</body>");

      expect(body).toContain(script);
      expect(body.split(SCRIPT).length).toEqual(2);
      expect(body).not.toContain("window.onload =");
    });

    it("finds the </body> after letters whose lowercase is longer", async function () {
      const body = await this.preview("<body>İstanbul</BODY></html>");

      expect(body).toContain("İstanbul<script>");
      expect(body).toMatch(/<\/script><\/BODY><\/html>$/);
    });

    it("works on a page without a </body>, but not on a fragment", async function () {
      expect(await this.preview("<!doctype html><p>Hello")).toContain(SCRIPT);
      expect(await this.preview("<p>Hello</p>")).toEqual("<p>Hello</p>");
    });
  });
});
