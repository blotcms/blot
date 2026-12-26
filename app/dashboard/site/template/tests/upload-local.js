describe("upload template file", function () {
  global.test.blog();
  global.test.tmp();

  const fs = require("fs-extra");
  const { join } = require("path");
  const Template = require("../../../../models/template");
  const uploadLocal = require("../save/upload-local");

  beforeEach(async function () {
    this.packageFile = join(
      this.blogDirectory,
      "Templates/upload-test/package.json"
    );
    await fs.outputJson(this.packageFile, { locals: { logo_url: "" } });
    await Template.buildFromFolder(this.blog.id);
    this.template = await Template.getMetadata(
      Template.makeID(this.blog.id, "upload-test")
    );
  });

  async function run(test, body, files) {
    const result = {};
    const next = jasmine.createSpy("next");
    await uploadLocal(
      {
        blog: test.blog,
        template: test.template,
        params: { templateSlug: "upload-test", key: "logo_url" },
        query: { ajax: "1" },
        headers: {},
        get: () => undefined,
        files,
        body: { _url: "logo_url", ...body },
      },
      { locals: {}, json: (value) => (result.body = value) },
      next
    );
    expect(next).not.toHaveBeenCalled();
    return result.body;
  }

  it("saves the file's URL to a template kept in the folder", async function () {
    const path = join(this.tmp, "logo.txt");
    await fs.writeFile(path, "logo");

    const { url } = await run(
      this,
      {},
      { upload: [{ path, size: 4, originalFilename: "logo.txt" }] }
    );

    expect(url).toContain("_template_assets/");
    expect((await fs.readJson(this.packageFile)).locals.logo_url).toEqual(url);

    await run(this, { upload: "" }, {});
    expect((await fs.readJson(this.packageFile)).locals.logo_url).toEqual("");
  });
});
