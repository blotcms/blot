describe("errors", function () {
  const config = require("../../config");
  const { set } = require("../../models/redirects");

  require("./util/setup")();

  it("redirects when a redirect is set", async function () {
    await set(this.blog.id, [{ from: "/redirect", to: "/" }]);

    const res = await this.get("/redirect", { redirect: "manual" });
    const body = await res.text();
    const location = res.headers.get("location");
    expect(res.status).toEqual(301);
    expect(body).toContain("Redirecting to /");
    expect(location).toEqual("/");
  });

  it("sends another platform's feed address to the site's feed", async function () {
    await this.template({ "feed.rss": "<rss></rss>" });

    for (const path of [
      "/feed/",
      "/RSS",
      "/feeds/posts/default?alt=rss",
      "/blog?format=rss",
      "/?format=rss",
    ]) {
      const res = await this.get(path, { redirect: "manual" });
      expect(res.status).withContext(path).toEqual(301);
      expect(res.headers.get("location"))
        .withContext(path)
        .toEqual("/feed.rss");
    }
  });

  it("leaves another platform's feed address alone without a feed", async function () {
    await this.template({
      "entries.html": "{{#entries}}{{/entries}}",
      "error.html": "Not found",
    });

    const res = await this.get("/feed/", { redirect: "manual" });
    expect(res.status).toEqual(404);
    expect(res.headers.get("location")).toBeNull();
  });

  it("shows a plain 404 page when the template has no error.html", async function () {
    await this.template({ "entries.html": "{{#entries}}{{/entries}}" });

    const res = await this.get("/no-such-page");
    const body = await res.text();

    expect(res.status).toEqual(404);
    expect(body).toContain("Page not found");
    expect(body).not.toContain("Error with your template");
  });

  it("gives error.html the status the page is sent with", async function () {
    await this.template({
      "entries.html": "{{#entries}}{{/entries}}",
      "error.html": "{{error.title}} {{error.status}}",
    });

    const res = await this.get("/page/0");

    expect(res.status).toEqual(400);
    expect(await res.text()).toEqual("Error 400");
  });

  it("lets a redirect take another platform's feed address", async function () {
    await this.template({ "feed.rss": "<rss></rss>" });
    await set(this.blog.id, [{ from: "/feed", to: "/elsewhere.xml" }]);

    const res = await this.get("/feed", { redirect: "manual" });
    expect(res.status).toEqual(301);
    expect(res.headers.get("location")).toEqual("/elsewhere.xml");
  });

  it("returns a nice error when the template does not exist", async function () {
    await this.blog.update({ template: "INVALID" });

    const res = await this.get("/");
    const body = await res.text();

    expect(res.status).toEqual(404);
    // todo: improve this error message
    expect(body).toContain("Cannot GET /");
  });

  it("returns a nice error when the blog has no template", async function () {
    await this.blog.update({ template: "" });

    const res = await this.get("/");
    const body = await res.text();

    expect(res.status).toEqual(404);
    // todo: improve this error message
    expect(body).toContain("Cannot GET /");
  });

  it("returns a nice error when the template has an issue and the request is on a preview domain", async function () {
    await this.template({
      "entries.html": "{{#unclosed}}tag",
    });

    const res = await this.fetch(
      config.protocol +
        "preview-of-my-local-on-" +
        this.blog.handle +
        "." +
        config.host
    );
    const body = await res.text();

    expect(res.status).toEqual(400);
    // todo: improve this error message
    expect(body).toContain("Error with your template");
    expect(body).toContain("unclosed");

    const mainRes = await this.get("/");
    const mainBody = await mainRes.text();

    expect(mainRes.status).toEqual(400);
    expect(mainBody).not.toContain("unclosed");
  });

  it("returns a 404 for tag and search pages a template has no view for", async function () {
    await this.template({ "entries.html": "Home" });

    for (const path of ["/tagged/foo", "/search?q=foo"]) {
      const res = await this.get(path);

      expect(res.status).toEqual(404);
      expect(await res.text()).toContain("Page not found");
    }
  });
});
