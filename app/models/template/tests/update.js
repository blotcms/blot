describe("template", function () {
  require("./setup")({ createTemplate: true });

  const update = require("../index").update;
  const getMetadata = require("../index").getMetadata;

  it("updates a template", async function () {
    const test = this;
    const updates = { description: "Updated template description" };
    await update(test.blog.id, test.template.name, updates);
    const template = await getMetadata(test.template.id);
    expect(template.description).toEqual(updates.description);
  });

  // Enable this once we have decided whether or not setMetadata
  // should be used for new templates. This might break uses of the
  // api internally so be carefull.
  xit("throws an error if you update a template which does not exist", async function () {
    try {
      await update(this.blog.owner, "nonexistent-template", {});
      fail("should have thrown");
    } catch (err) {
      expect(err instanceof Error).toEqual(true);
    }
  });
});
