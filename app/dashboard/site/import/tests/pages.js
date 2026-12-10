describe("import pages", function () {
  global.test.site({ login: true });

  const SOURCES = [
    "wordpress",
    "squarespace",
    "substack",
    "dev-to",
    "hashnode",
    "ghost",
    "flickr",
    "instagram",
    "threads",
    "linkedin",
    "medium",
    "movable-type",
    "tumblr",
    "tumblr-export",
    "blogger",
    "arena",
    "goodreads",
    "feed",
    "x",
    "letterboxd",
    "day-one",
    "write-as",
    "bear-blog",
    "buttondown",
  ];

  it("lists every importer, each with a page and an icon", async function () {
    const base = `/sites/${this.blog.handle}/import`;
    const $ = await this.parse(base);

    for (const slug of SOURCES) {
      expect($(`a[href="${base}/${slug}"]`).length).toBe(1, slug);
      const page = await this.parse(`${base}/${slug}`);
      expect(page('input[name="_csrf"]').length).toBeGreaterThan(0, slug);
      const icon = page(".import-info__logo").attr("src");
      const res = await this.fetch(icon);
      expect(res.status).toBe(200, icon);
    }
  }, 60000);

  it("refuses a Ghost upload that isn't a JSON file without starting an import", async function () {
    const base = `/sites/${this.blog.handle}/import`;
    await this.parse(base + "/ghost");

    const form = new FormData();
    form.append("_csrf", this.cookies["__Host-csrf"]);
    form.append(
      "exportUpload",
      new Blob(["<xml/>"], { type: "text/xml" }),
      "export.xml"
    );

    const res = await this.fetch(base + "/ghost", {
      method: "POST",
      body: form,
      redirect: "manual",
    });
    expect(res.status).toBe(302);

    // A page showing an error message answers 400 (dashboard/util/message)
    const page = await this.fetch(base + "/ghost");
    expect(page.status).toBe(400);
    expect(await page.text()).toContain(
      "Please upload the .json file Ghost exported."
    );
  });
});
