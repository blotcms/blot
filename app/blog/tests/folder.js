// {{#folder}} (render/retrieve/folder.js) on real routes: a folder and its
// subfolders at their own URLs, breadcrumbs, paging, and passing a path that
// isn't a folder on to the routes after it
describe("folder", function () {
  require("./util/setup")();

  const VIEW =
    "{{#folder}}" +
    "<h1>{{name}}</h1>" +
    "{{#breadcrumbs}}<b>{{name}}={{{url}}}</b>{{/breadcrumbs}}" +
    "{{#items}}<i>{{name}}|{{#directory}}dir|{{{url}}}{{/directory}}{{#file}}file{{/file}}</i>{{/items}}" +
    "{{#pagination}}<p>{{current}}/{{total}} {{{next_url}}} {{{previous_url}}}</p>{{/pagination}}" +
    "{{/folder}}";

  async function setup(context, locals = {}) {
    await context.template(
      {
        "references.html": VIEW,
        "entry.html": "ENTRY {{entry.title}}",
        "error.html": "ERROR {{error.status}}",
      },
      {
        views: {
          "references.html": {
            url: [
              "/references",
              "/references/page/:page",
              "/references/*path/page/:page",
              "/references/*path",
            ],
            locals: Object.assign({ folder_root: "/References" }, locals),
          },
        },
      }
    );
  }

  function items(html) {
    return [...html.matchAll(/<i>([^<]*)<\/i>/g)].map((m) => m[1]);
  }

  function crumbs(html) {
    return [...html.matchAll(/<b>([^<]*)<\/b>/g)].map((m) => m[1]);
  }

  it("lists the root with folders first, in natural order", async function () {
    await this.write({ path: "/References/b.txt", content: "B" });
    await this.write({ path: "/References/a10.txt", content: "A10" });
    await this.write({ path: "/References/a2.txt", content: "A2" });
    await this.write({ path: "/References/Type/x.txt", content: "X" });
    await this.write({ path: "/References/Design/y.txt", content: "Y" });
    await this.write({ path: "/References/.hidden.txt", content: "H" });
    await setup(this);

    const html = await this.text("/references");

    expect(items(html)).toEqual([
      "Design|dir|/references/Design",
      "Type|dir|/references/Type",
      "a2.txt|file",
      "a10.txt|file",
      "b.txt|file",
    ]);
    expect(crumbs(html)).toEqual(["References=/references"]);
  });

  it("shows a subfolder at its own URL, whatever its case", async function () {
    await this.write({
      path: "/References/Design/Type Specimens/a.txt",
      content: "A",
    });
    await this.write({ path: "/References/Design/b.txt", content: "B" });
    await setup(this);

    const html = await this.text("/references/design");

    expect(html).toContain("<h1>Design</h1>");
    expect(items(html)).toEqual([
      "Type Specimens|dir|/references/Design/Type%20Specimens",
      "b.txt|file",
    ]);

    const deeper = await this.text("/references/Design/Type%20Specimens");

    expect(items(deeper)).toEqual(["a.txt|file"]);
    expect(crumbs(deeper)).toEqual([
      "References=/references",
      "Design=/references/Design",
      "Type Specimens=/references/Design/Type%20Specimens",
    ]);
  });

  it("pages a folder at real URLs", async function () {
    for (let i = 1; i <= 5; i++)
      await this.write({ path: `/References/Big/${i}.txt`, content: "" + i });
    await setup(this, { folder_page_size: 2 });

    const first = await this.text("/references/Big");
    expect(items(first)).toEqual(["1.txt|file", "2.txt|file"]);
    expect(first).toContain("<p>1/3 /references/Big/page/2 </p>");

    const second = await this.text("/references/Big/page/2");
    expect(items(second)).toEqual(["3.txt|file", "4.txt|file"]);
    expect(second).toContain(
      "<p>2/3 /references/Big/page/3 /references/Big</p>"
    );

    const res = await this.get("/references/Big/page/4");
    expect(res.status).toBe(404);
  });

  it("passes a path that isn't a folder on to the next route", async function () {
    await this.write({ path: "/References/Design/a.txt", content: "A" });
    await this.write({ path: "/References/notes.txt", content: "Notes" });
    await setup(this);

    // A file in the root folder is served as itself
    const file = await this.get("/references/notes.txt");
    expect(file.status).toBe(200);
    expect(await file.text()).toContain("Notes");

    // A hidden or missing folder is the blog's 404
    expect((await this.get("/references/missing")).status).toBe(404);
    expect((await this.get("/references/.git")).status).toBe(404);
  });

  it("hides names starting with an underscore when asked", async function () {
    await this.write({ path: "/References/_private/a.txt", content: "A" });
    await this.write({ path: "/References/public.txt", content: "P" });
    await setup(this, { folder_hide_underscore: true });

    expect(items(await this.text("/references"))).toEqual(["public.txt|file"]);
    expect((await this.get("/references/_private")).status).toBe(404);
  });
  it("opens a folder whose name holds a percent sign", async function () {
    await this.write({ path: "/References/100%/a.txt", content: "A" });
    await this.write({ path: "/References/a%20b/b.txt", content: "B" });
    await this.write({ path: "/References/a b/c.txt", content: "C" });
    await setup(this);

    const root = await this.text("/references");
    expect(items(root)).toContain("100%|dir|/references/100%25");
    expect(items(root)).toContain("a%20b|dir|/references/a%2520b");

    expect(items(await this.text("/references/100%25"))).toEqual([
      "a.txt|file",
    ]);
    expect(items(await this.text("/references/a%2520b"))).toEqual([
      "b.txt|file",
    ]);
  });

  it("works with one pattern for folders and their pages", async function () {
    for (let i = 1; i <= 3; i++)
      await this.write({ path: `/References/Big/${i}.txt`, content: "" + i });
    await this.template(
      { "references.html": VIEW, "error.html": "ERROR" },
      {
        views: {
          "references.html": {
            url: "/references{/*path}{/page/:page}",
            locals: { folder_root: "/References", folder_page_size: 2 },
          },
        },
      }
    );

    expect(items(await this.text("/references"))).toEqual([
      "Big|dir|/references/Big",
    ]);

    const first = await this.text("/references/Big");
    expect(items(first)).toEqual(["1.txt|file", "2.txt|file"]);
    expect(first).toContain("<p>1/2 /references/Big/page/2 </p>");
  });
});
