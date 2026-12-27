describe("routing", function () {
  require("./util/setup")();

  it("keeps an encoded # or ? in a URL parameter", async function () {
    await this.template(
      { "topic.html": "{{{request.params.topic}}}" },
      { views: { "topic.html": { url: "/topics/:topic" } } }
    );

    const topic = async (path) => (await this.get("/topics/" + path)).text();

    expect(await topic("c%23")).toEqual("c#");
    expect(await topic("why%3F")).toEqual("why?");
    expect(await topic("literal%2523%23")).toEqual("literal%23#");
    expect(await topic("plain?a=b")).toEqual("plain");
  });

  it("retrieves template views with params", async function () {
    await this.write({ path: "/post.txt", content: "Foo" });

    await this.template(
      {
        "example.html": "Success {{request.params.page}}",
      },
      {
        views: {
          "example.html": {
            name: "example.html",
            url: ["/eg/page/:page", "/e g", "/ë"],
          },
        },
      }
    );

    // Test with params
    const res = await this.get(`/eg/page/1`);
    const body = await res.text();

    expect(body).toContain("Success 1");

    // Test without params
    const res2 = await this.get(`/eg/page/x`);
    const body2 = await res2.text();

    expect(body2).toContain("Success ");

    // Test spaces
    const res3 = await this.get(`/e%20g`);
    const body3 = await res3.text();

    expect(body3).toContain("Success ");

    // Test accented characters
    const res4 = await this.get(`/ë`);
    const body4 = await res4.text();

    expect(body4).toContain("Success ");
  });

  it("routes an exact view URL before a parameter pattern of a view that sorts earlier", async function () {
    await this.template(
      {
        "entry.html": "ENTRY VIEW {{request.params.slug}}",
        "style.css": "body { color: red }",
      },
      {
        views: {
          "entry.html": { url: ["/:slug"] },
          "style.css": { url: ["/style.css"] },
        },
      }
    );

    const css = await this.get("/style.css");
    expect(await css.text()).toContain("color: red");

    const other = await this.get("/hello");
    expect(await other.text()).toContain("ENTRY VIEW hello");
  });

  it("when there are duplicate URLs, router will serve an entry, then a template view, then a file in that order", async function () {
    // Prepare the template, entry, and file
    await this.write({
      path: "/foo.txt",
      content: "Link: /about.txt\n\nENTRY",
    });
    await this.template({
      "about.txt": "VIEW",
      "entry.html": "{{{entry.html}}}",
    });
    await this.write({ path: "/about.txt", content: "FILE" });

    // Check that the entry is served first
    const res2 = await this.get("/about.txt");
    const body2 = await res2.text();
    expect(res2.status).toEqual(200);
    expect(body2.trim()).toContain("ENTRY");

    // remove the entry
    await this.remove("/foo.txt");

    // Check that the template view is served next
    const res = await this.get("/about.txt");
    const body = await res.text();
    expect(res.status).toEqual(200);
    expect(body.trim()).toEqual("VIEW");

    // remove the template view
    await this.template({ "entry.html": "{{{entry.html}}}" });

    // Check that the file is served last
    const res3 = await this.get("/about.txt");
    const body3 = await res3.text();
    expect(res3.status).toEqual(200);
    expect(body3.trim()).toEqual("FILE");
  });

  it("does not 500 on malformed percent-encoding in the URL", async function () {
    await this.template({ "entries.html": "ok" });

    const res = await this.getWithRawPath("/%E0%A4%A");
    expect(res.status).not.toEqual(500);
  });

  it("reads a URL parameter by the name the pattern gave it, in any case", async function () {
    await this.template(
      {
        "eg.html":
          "{{request.params.postName}} {{request.params.postname}} {{request.params.other}}.",
      },
      { views: { "eg.html": { url: "/eg/:postName" } } }
    );

    const res = await this.get("/eg/hello");
    expect(await res.text()).toEqual("hello hello .");
  });
});
