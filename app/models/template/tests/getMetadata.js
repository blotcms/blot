describe("template", function () {
  require("./setup")({ createTemplate: true });

  const getMetadata = require("../index").getMetadata;

  it("gets a template", async function () {
    const test = this;
    const template = await getMetadata(test.template.id);
    expect(template).toEqual(test.template);
  });

  it("returns ENOENT when template does not exist", async function () {
    let template;
    try {
      template = await getMetadata("nonexistent:template");
      fail("should have thrown");
    } catch (err) {
      expect(err instanceof Error).toBe(true);
      expect(err.code).toEqual("ENOENT");
      expect(template).toBeFalsy();
    }
  });

  it("returns a promise when called without a callback", async function () {
    const template = await getMetadata(this.template.id);
    expect(template.id).toEqual(this.template.id);

    let error;
    try {
      await getMetadata("nonexistent:template");
    } catch (e) {
      error = e;
    }
    expect(error instanceof Error).toBe(true);
    expect(error.code).toEqual("ENOENT");
  });
});
