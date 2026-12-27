describe("reset template route", function () {
  global.test.blog();

  const Blog = require("../../../../models/blog");
  const Template = require("../../../../models/template");
  const folder = require("../../../../storage/folder");
  const router = require("../index");

  const resetHandler = router.stack
    .find(({ route }) => route && route.path === "/:templateSlug/reset")
    .route.stack.find(({ method }) => method === "post").handle;

  const slug = "reset-test";
  const dir = "/Templates/Reset-Test";

  beforeEach(async function () {
    const original = await Template.create("SITE", slug, {});
    await Template.setView(original.id, {
      name: "style.css",
      content: "body { color: blue }",
    });
    await Template.setMetadata(original.id, {
      name: "Reset Original",
      locals: { page_size: 5 },
    });
  });

  afterEach(async function () {
    await Template.drop("SITE", slug);
  });

  it("puts the original files back in a template's folder for good", async function () {
    const write = (name, text) =>
      folder.write(this.blog.id, dir + "/" + name, text);

    await write("style.css", "body { color: red }");
    await write("added.html", "Added");
    await write("mistake.html", "{{#title}}");
    await write("package.json", JSON.stringify({ locals: { page_size: 9 } }));
    await Template.buildFromFolder(this.blog.id);

    const id = Template.makeID(this.blog.id, slug);
    await Blog.set(this.blog.id, { template: id });
    const template = await Template.getMetadata(id);
    expect(template.localEditing).toEqual(true);

    await new Promise((resolve, reject) => {
      resetHandler(
        { blog: this.blog, template },
        { locals: { dashboardBase: "/sites/test" }, message: resolve },
        reject
      );
    });

    const read = async (name) =>
      (await folder.read(this.blog.id, dir + "/" + name)).toString();

    expect(await read("style.css")).toEqual("body { color: blue }");
    expect(JSON.parse(await read("package.json")).locals.page_size).toEqual(5);

    // A sync reads the folder again
    await Template.buildFromFolder(this.blog.id);

    const { metadata, views } = await Template.getAllViews(id);
    expect(metadata.localEditing).toEqual(true);
    expect(metadata.name).toEqual("Reset Original");
    expect(metadata.locals.page_size).toEqual(5);
    expect(Object.keys(views)).toEqual(["style.css"]);
    expect(views["style.css"].content).toEqual("body { color: blue }");
    expect((await Blog.get({ id: this.blog.id })).template).toEqual(id);

    for (const name of ["added.html", "mistake.html"])
      expect(await folder.exists(this.blog.id, dir + "/" + name)).toEqual(
        false
      );
  });
});
