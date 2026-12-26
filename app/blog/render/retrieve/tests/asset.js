const asset = require("../asset");

describe("asset", function () {
  async function getLambda() {
    const factory = await asset({}, {});
    return factory();
  }

  it("adds a leading slash and a cache-busting query string for files with an extension", async function () {
    const lambda = await getLambda();
    const render = (text) => text.replace("{{cacheID}}", "123");

    expect(lambda("logo.png", render)).toEqual(
      "/logo.png?cache=123&amp;extension=.png"
    );
  });

  it("leaves an existing leading slash alone", async function () {
    const lambda = await getLambda();
    const render = (text) => text.replace("{{cacheID}}", "123");

    expect(lambda("/logo.png", render)).toEqual(
      "/logo.png?cache=123&amp;extension=.png"
    );
  });

  it("does not append a cache-busting query string for text without an extension", async function () {
    const lambda = await getLambda();
    const render = (text) => text;

    expect(lambda("logo", render)).toEqual("/logo");
  });

  describe("with a CDN manifest", function () {
    const BLOT_CDN_TOKEN = require("../../replaceFolderLinks/cdnToken");

    async function getLambdaFor(req) {
      const factory = await asset(req, {});
      return factory();
    }

    const request = (cdn) => ({
      blog: { id: "blog_1" },
      template: { id: "blog_1:t", cdn },
    });

    it("returns the CDN URL of a file the manifest resolves", async function () {
      const lambda = await getLambdaFor(
        request({ "img/a.png": { path: "/img/a.png", version: "abc12345" } })
      );
      const render = (text) => text;

      expect(lambda("/img/a.png", render)).toEqual(
        BLOT_CDN_TOKEN + "/blog_1/folder/v-abc12345/img/a.png"
      );
      expect(lambda("img/a.png", render)).toEqual(
        BLOT_CDN_TOKEN + "/blog_1/folder/v-abc12345/img/a.png"
      );
    });

    it("keeps the cache-busted URL for a target the manifest doesn't resolve", async function () {
      const lambda = await getLambdaFor(request({}));
      const render = (text) => text.replace("{{cacheID}}", "123");

      expect(lambda("/img/a.png", render)).toEqual(
        "/img/a.png?cache=123&amp;extension=.png"
      );
    });

    it("keeps the cache-busted URL for a rendered view", async function () {
      const lambda = await getLambdaFor(
        request({ "style.css": "0123456789abcdef" })
      );
      const render = (text) => text.replace("{{cacheID}}", "123");

      expect(lambda("/style.css", render)).toEqual(
        "/style.css?cache=123&amp;extension=.css"
      );
    });

    it("keeps the cache-busted URL on a preview subdomain", async function () {
      const req = request({
        "img/a.png": { path: "/img/a.png", version: "abc12345" },
      });
      req.preview = true;
      const lambda = await getLambdaFor(req);
      const render = (text) => text.replace("{{cacheID}}", "123");

      expect(lambda("/img/a.png", render)).toEqual(
        "/img/a.png?cache=123&amp;extension=.png"
      );
    });
  });

  describe("rendered by a template", function () {
    const mustache = require("mustache");

    async function render(template, locals) {
      return mustache.render(template, {
        asset: await asset({}, {}),
        cacheID: "123",
        ...locals,
      });
    }

    it("resolves a path held in a variable, escaped or not", async function () {
      const expected = "/logo.png?cache=123&amp;extension=.png";
      const locals = { logo: "/logo.png" };

      expect(await render("{{#asset}}{{logo}}{{/asset}}", locals)).toEqual(
        expected
      );
      expect(await render("{{#asset}}{{{logo}}}{{/asset}}", locals)).toEqual(
        expected
      );
    });

    it("ignores spaces around the path", async function () {
      expect(await render("{{#asset}} /style.css {{/asset}}")).toEqual(
        "/style.css?cache=123&amp;extension=.css"
      );
    });

    it("keeps a path's own query string and fragment", async function () {
      expect(await render("{{#asset}}/a.woff2?v=2{{/asset}}")).toEqual(
        "/a.woff2?v=2&amp;cache=123&amp;extension=.woff2"
      );
      expect(await render("{{#asset}}/icons.svg#home{{/asset}}")).toEqual(
        "/icons.svg?cache=123&amp;extension=.svg#home"
      );
    });

    it("leaves a full URL as it is", async function () {
      const url = "https://example.com/logo.png";
      expect(
        await render("{{#asset}}{{{logo}}}{{/asset}}", { logo: url })
      ).toEqual(url);
    });
  });
});
