describe("scripts/template/backfill-url-patterns", function () {
  const client = require("../../../app/models/client");
  const key = require("../../../app/models/template/key");
  const Template = require("../../../app/models/template");
  const backfill = require("../backfill-url-patterns");

  global.test.blog();

  beforeEach(async function () {
    spyOn(console, "log");

    await Template.create(this.blog.id, "backfill", {});

    const templates = await Template.getTemplateList(this.blog.id);

    this.template = templates.find(
      (template) =>
        template.name === "backfill" && template.owner === this.blog.id
    );

    const id = this.template.id;

    // A view saved before setView stored URL patterns: only the exact-URL key
    // points to it
    this.setLegacyView = async (name, url) => {
      await client.sAdd(key.allViews(id), name);
      await client.hSet(key.view(id, name), {
        name,
        url,
        content: "<p>" + name + "</p>",
      });
      await client.set(key.url(id, url), name);
    };

    this.cacheID = async () => (await Template.getMetadata(id)).cacheID || null;

    this.run = (apply) => backfill({ identifier: id, apply: apply });
  });

  it("gives a view with only the old key a URL patterns field", async function () {
    const id = this.template.id;

    await this.setLegacyView("about.html", "/about");

    expect((await Template.getViewByURL(id, "/about")).viewName).toEqual(
      "about.html"
    );

    const before = await this.cacheID();
    const totals = await this.run(true);

    expect(totals.backfilled).toBe(1);
    expect(totals.changed).toBe(1);
    expect(await client.hGet(key.urlPatterns(id), "about.html")).toEqual(
      '["/about"]'
    );
    expect(
      await client.hGet(key.view(id, "about.html"), "urlPatterns")
    ).toEqual('["/about"]');
    expect(await this.cacheID()).not.toEqual(before);

    // Still routed to the same view, now by its pattern
    const resolved = await Template.getViewByURL(id, "/about");

    expect(resolved.viewName).toEqual("about.html");
    expect(resolved.pattern).toEqual("/about");

    // The old key is kept
    expect(await client.get(key.url(id, "/about"))).toEqual("about.html");

    // A second run has nothing to do
    expect((await this.run(true)).backfilled).toBe(0);
  });

  it("leaves a template that is already complete alone", async function () {
    const id = this.template.id;

    await Template.setView(id, {
      name: "page.html",
      url: ["/page/:n", "/"],
      content: "page",
    });

    const before = await this.cacheID();
    const totals = await this.run(true);

    expect(totals.backfilled).toBe(0);
    expect(totals.changed).toBe(0);
    expect(await this.cacheID()).toEqual(before);
  });

  it("writes nothing on a dry run", async function () {
    const id = this.template.id;

    await this.setLegacyView("about.html", "/about");

    const before = await this.cacheID();
    const totals = await this.run(false);

    expect(totals.backfilled).toBe(1);
    expect(await client.hExists(key.urlPatterns(id), "about.html")).toBeFalsy();
    expect(
      await client.hExists(key.view(id, "about.html"), "urlPatterns")
    ).toBeFalsy();
    expect(await this.cacheID()).toEqual(before);
  });

  it("skips a template whose routing would change", async function () {
    const id = this.template.id;

    // b.html owns /x by its pattern; a.html has the same URL by the old key
    // only, and would win on name once it had a pattern
    await Template.setView(id, { name: "b.html", url: "/x", content: "b" });
    await this.setLegacyView("a.html", "/x");

    expect((await Template.getViewByURL(id, "/x")).viewName).toEqual("b.html");

    const totals = await this.run(true);

    expect(totals.conflicted).toBe(1);
    expect(totals.backfilled).toBe(0);
    expect(await client.hExists(key.urlPatterns(id), "a.html")).toBeFalsy();
    expect((await Template.getViewByURL(id, "/x")).viewName).toEqual("b.html");
  });

  it("backfills a template whose routing would change when allowed", async function () {
    const id = this.template.id;

    await Template.setView(id, { name: "b.html", url: "/x", content: "b" });
    await this.setLegacyView("a.html", "/x");

    const totals = await backfill({
      identifier: id,
      apply: true,
      allowRoutingChanges: true,
    });

    expect(totals.conflicted).toBe(1);
    expect(totals.backfilled).toBe(1);
    expect(await client.hExists(key.urlPatterns(id), "a.html")).toBeTruthy();
  });

  it("reports old keys that point at views which no longer exist", async function () {
    const id = this.template.id;

    await client.set(key.url(id, "/gone"), "gone.html");

    const totals = await this.run(false);

    expect(totals.missingViewKeys).toBe(1);
    expect(await client.get(key.url(id, "/gone"))).toEqual("gone.html");
  });
});
