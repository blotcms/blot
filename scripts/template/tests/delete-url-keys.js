describe("scripts/template/delete-url-keys", function () {
  const client = require("../../../app/models/client");
  const key = require("../../../app/models/template/key");
  const Template = require("../../../app/models/template");
  const deleteURLKeys = require("../delete-url-keys");

  global.test.blog();

  beforeEach(async function () {
    spyOn(console, "log");

    await Template.create(this.blog.id, "old-keys", {});

    const templates = await Template.getTemplateList(this.blog.id);

    this.template = templates.find(
      (template) =>
        template.name === "old-keys" && template.owner === this.blog.id
    );

    const id = this.template.id;

    this.urlKey = (url) => "template:" + id + ":url:" + url;

    await client.set(this.urlKey("/about"), "about.html");
    await client.set(this.urlKey("/a:url:b"), "odd.html");

    await Template.setView(id, {
      name: "page.html",
      url: "/page",
      content: "<p>page</p>",
    });

    this.run = (apply) => deleteURLKeys({ templateID: id, apply });
  });

  it("counts the old keys without deleting them by default", async function () {
    const totals = await this.run(false);

    expect(totals.deleted).toBe(2);
    expect(await client.exists(this.urlKey("/about"))).toBe(1);
    expect(await client.exists(this.urlKey("/a:url:b"))).toBe(1);
  });

  it("deletes the old keys with apply and leaves the view's own keys", async function () {
    const id = this.template.id;
    const totals = await this.run(true);

    expect(totals.deleted).toBe(2);
    expect(await client.exists(this.urlKey("/about"))).toBe(0);
    expect(await client.exists(this.urlKey("/a:url:b"))).toBe(0);
    expect(await client.hGet(key.urlPatterns(id), "page.html")).toEqual(
      '["/page"]'
    );
    expect((await Template.getViewByURL(id, "/page")).viewName).toEqual(
      "page.html"
    );

    expect((await this.run(true)).deleted).toBe(0);
  });

  it("skips a key that is not a string", async function () {
    await client.sAdd(this.urlKey("/set"), "x");

    const totals = await this.run(true);

    expect(totals.skipped).toBe(1);
    expect(await client.exists(this.urlKey("/set"))).toBe(1);
  });

  it("skips a view key whose name contains the separator", async function () {
    const id = this.template.id;
    const viewKey = key.view(id, "x:url:y");

    // A string here too, so only the template ID check keeps it
    await client.set(viewKey, "x");

    const totals = await deleteURLKeys({
      templateID: id + ":view:x",
      apply: true,
    });

    expect(totals.matched).toBe(1);
    expect(totals.skipped).toBe(1);
    expect(await client.exists(viewKey)).toBe(1);

    await client.del(viewKey);
  });
});
