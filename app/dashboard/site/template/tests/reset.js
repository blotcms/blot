describe("reset template route", function () {
  global.test.blog();

  const Template = require("../../../../models/template");
  const folder = require("../../../../storage/folder");
  const router = require("../index");

  const resetHandler = router.stack
    .find(({ route }) => route && route.path === "/:templateSlug/reset")
    .route.stack.find(({ method }) => method === "post").handle;

  it("removes a template's folder, so its changes don't come back", async function () {
    await folder.write(
      this.blog.id,
      "/Templates/reset-test/style.css",
      "body { color: red }"
    );
    await Template.buildFromFolder(this.blog.id);

    const id = Template.makeID(this.blog.id, "reset-test");
    const template = await Template.getMetadata(id);
    expect(template.localEditing).toEqual(true);

    await new Promise((resolve, reject) => {
      resetHandler(
        { blog: this.blog, template },
        { locals: { dashboardBase: "/sites/test" }, message: resolve },
        reject
      );
    });

    await Template.buildFromFolder(this.blog.id);
    await expectAsync(Template.getMetadata(id)).toBeRejectedWith(
      jasmine.objectContaining({ code: "ENOENT" })
    );
    expect(
      await folder.exists(this.blog.id, "/Templates/reset-test/style.css")
    ).toEqual(false);
  });
});
