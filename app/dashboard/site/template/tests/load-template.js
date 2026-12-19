describe("template loader", function () {
  global.test.blog();

  const Template = require("../../../../models/template");
  const loadTemplate = require("../load/template");

  it("finds a Chinese-named template by its id suffix", async function () {
    await Template.create(this.blog.id, "所谓空想1.0", {});
    const created = (await Template.getTemplateList(this.blog.id)).find(
      (template) => template.name === "所谓空想1.0"
    );
    const found = await loadTemplate.getTemplate(
      this.blog.id,
      created.id.split(":").slice(1).join(":")
    );
    expect(found.id).toEqual(created.id);
  });

  const load = (blog, templateSlug) =>
    new Promise((resolve, reject) => {
      const req = {
        blog,
        baseUrl: "/sites/" + blog.handle + "/template",
        originalUrl: "/sites/" + blog.handle + "/template/" + templateSlug,
        params: { templateSlug },
      };
      const res = {
        locals: { breadcrumbs: { add() {} } },
        redirect: reject,
      };
      loadTemplate(req, res, (err) =>
        err ? reject(err) : resolve({ req, res })
      );
    });

  [
    "所谓空想1.0",
    "空想的架构",
    "Résumé theme",
    "Zażółć gęślą",
    "Привет мир",
  ].forEach(function (name) {
    it("opens a template named " + name, async function () {
      await Template.create(this.blog.id, name, {});

      const created = (await Template.getTemplateList(this.blog.id)).find(
        (template) => template.name === name
      );

      // The dashboard links to a template by the suffix of its id
      const slug = created.id.split(":").slice(1).join(":");
      const { req, res } = await load(this.blog, slug);

      expect(res.locals.templateMissing).toBe(false);
      expect(req.template.id).toEqual(created.id);
      expect(req.template.name).toEqual(name);
    });
  });
});

describe("saving a template with a non-Latin name", function () {
  global.test.blog();

  const Template = require("../../../../models/template");
  const persistTemplateUpdate = require("../save/persist-template-update");

  it("stores the change on that template and can drop it", async function () {
    const name = "所谓空想1.0";
    await Template.create(this.blog.id, name, {});
    const created = (await Template.getTemplateList(this.blog.id)).find(
      (template) => template.name === name
    );
    const slug = created.id.split(":").slice(1).join(":");

    await new Promise((resolve, reject) => {
      const req = {
        blog: this.blog,
        baseUrl: "/sites/x/template",
        url: "/" + slug,
        params: { templateSlug: slug },
        template: created,
        locals: { background_color: "#123456" },
        partials: {},
        headers: {},
        get: () => "",
      };
      const res = {
        locals: {},
        message: resolve,
        json: resolve,
        status: () => res,
        send: resolve,
        end: resolve,
      };
      persistTemplateUpdate(req, res, (err) => (err ? reject(err) : resolve()));
    });

    const stored = await Template.getMetadata(created.id);
    expect(stored.locals.background_color).toEqual("#123456");

    await Template.drop(this.blog.id, slug);
    const remaining = await Template.getTemplateList(this.blog.id);
    expect(remaining.some((template) => template.id === created.id)).toBe(
      false
    );
  });
});
