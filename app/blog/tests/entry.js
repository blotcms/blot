const getEntry = require("../../models/entry/get");

describe("entry", function () {
  require("./util/setup")();

  it("renders an entry", async function () {
    await this.write({ path: "/a.txt", content: "Link: a\nHello, A!" });

    const body = await this.text("/a", { redirect: "manual" });

    expect(body).toContain("Hello, A!");
  });

  it("if you change an entry's url, the old one will redirect", async function () {
    await this.write({ path: "/a.txt", content: "Link: a\nHello, A!" });
    await this.write({ path: "/a.txt", content: "Link: b\nHello, A!" });

    const res = await this.get("/a", { redirect: "manual" });
    const body = await res.text();

    expect(res.status).toEqual(302);
    expect(body).toContain("Redirecting to /b");

    // it won't redirect if the old URL is the index page (we don't want to clobber the index page)
    await this.write({ path: "/index.txt", content: "Link: /\nHello, A!" });

    expect(await this.text("/", { redirect: "manual" })).toContain("Hello, A!");

    // change the index page
    await this.write({ path: "/index.txt", content: "Link: /c\nHello, A!" });

    const res3 = await this.get("/", { redirect: "manual" });
    expect(res3.status).not.toEqual(302);
  });

  it("serves a template view at an entry's old URL instead of redirecting", async function () {
    await this.template(
      {
        "archives.html": "The archives page",
        "entry.html": "{{{entry.html}}}",
      },
      {
        views: {
          "archives.html": { name: "archives.html", url: ["/archives"] },
          "entry.html": { name: "entry.html", url: ["/:slug"] },
        },
      }
    );

    await this.write({ path: "/a.txt", content: "Link: archives\nOld!" });

    // The entry has the URL, so it wins over the view
    expect(await this.text("/archives", { redirect: "manual" })).toContain(
      "Old!"
    );

    await this.write({ path: "/a.txt", content: "Link: old-archives\nOld!" });

    const res = await this.get("/archives", { redirect: "manual" });
    expect(res.status).toEqual(200);
    expect(await res.text()).toContain("The archives page");

    // An old URL that only a parameter pattern matches still redirects
    await this.write({ path: "/b.txt", content: "Link: b\nB!" });
    await this.write({ path: "/b.txt", content: "Link: c\nB!" });

    const res2 = await this.get("/b", { redirect: "manual" });
    expect(res2.status).toEqual(302);
    expect(await res2.text()).toContain("Redirecting to /c");
  });

  it("serves a template view over an entry whose URL Blot picked, but not over one set with Link", async function () {
    const writingTemplate = {
      "writing.html": "The writing page",
      "entry.html": "{{{entry.html}}}",
    };
    const writingViews = {
      views: {
        "writing.html": { name: "writing.html", url: ["/writing"] },
        "entry.html": { name: "entry.html", url: ["/:slug"] },
      },
    };
    const urlOf = async (path) => (await getEntry(this.blog.id, path)).url;

    // Saved before the template had the view, it takes /writing
    await this.template({ "entry.html": "{{{entry.html}}}" });
    await this.write({ path: "/Writing.txt", content: "# Writing\n\nA post" });
    expect(await urlOf("/Writing.txt")).toEqual("/writing");

    // The view wins at once, before the entry is saved again
    await this.template(writingTemplate, writingViews);

    let res = await this.get("/writing", { redirect: "manual" });
    expect(res.status).toEqual(200);
    expect(await res.text()).toContain("The writing page");

    // Saved again, the entry moves to a URL of its own
    await this.write({ path: "/Writing.txt", content: "# Writing\n\nA post!" });

    const moved = await urlOf("/Writing.txt");
    expect(moved).not.toEqual("/writing");
    expect(await this.text(moved, { redirect: "manual" })).toContain("A post!");

    // and its old URL serves the view rather than redirecting
    res = await this.get("/writing", { redirect: "manual" });
    expect(res.status).toEqual(200);
    expect(await res.text()).toContain("The writing page");

    // A new entry never takes the view's URL
    await this.write({ path: "/b/writing.txt", content: "# Writing\n\nB" });
    expect(await urlOf("/b/writing.txt")).not.toEqual("/writing");

    // A URL set with Link still beats the view
    await this.write({ path: "/c.txt", content: "Link: /writing\n\nMine" });
    expect(await urlOf("/c.txt")).toEqual("/writing");
    expect(await this.text("/writing", { redirect: "manual" })).toContain(
      "Mine"
    );
  });

  it("will not render a scheduled entry unless the query string scheduled is set to true", async function () {
    // 1 year from now
    const date = new Date();
    date.setFullYear(date.getFullYear() + 1);
    const dateString = date.toISOString();

    await this.write({
      path: "/a.txt",
      content: "Link: a\nDate: " + dateString + "\n\nHello, A!",
    });

    const res = await this.get("/a");

    expect(res.status).toEqual(404);

    const body = await this.text("/a?scheduled=true");

    expect(body).toContain("Hello, A!");
  });

  it("answers ?format=json with the post's title, summary and thumbnails", async function () {
    await this.write({
      path: "/a.txt",
      content: "Link: a\nTags: x, y\n\n# Hello\n\nA short post.",
    });

    const res = await this.get("/a?format=json", { redirect: "manual" });
    const json = await res.json();

    expect(res.status).toEqual(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(json.title).toEqual("Hello");
    expect(json.url).toEqual("/a");
    expect(json.summary).toContain("A short post");
    expect(json.tags).toEqual(["x", "y"]);
    expect(json.description).toEqual("");
  });

  it("keeps ?format=json when it redirects an old URL", async function () {
    await this.write({ path: "/a.txt", content: "Link: a\nHello, A!" });
    await this.write({ path: "/a.txt", content: "Link: b\nHello, A!" });

    const res = await this.get("/a?format=json", { redirect: "manual" });

    expect(res.status).toEqual(302);
    expect(res.headers.get("location")).toEqual("/b?format=json");
  });

  it("answers ?format=json with a 404 for a draft or a missing post", async function () {
    const res = await this.get("/missing?format=json", { redirect: "manual" });

    expect(res.status).toEqual(404);
  });

  it("redirects to the source file for a post with ?source=true", async function () {
    await this.write({ path: "/a.txt", content: "Link: a\nHello, A!" });

    const res = await this.get("/a?source=true", { redirect: "manual" });
    const body = await res.text();

    expect(res.status).toEqual(302);
    expect(res.headers.get("location")).toEqual("/a.txt");
    expect(body).toContain("Redirecting to /a.txt");
  });

  it("renders the entry against other urls", async function () {
    await this.write({ path: "/a.txt", content: "Link: a\nHello, A!" });

    const urls = [
      "/A", // case insensitive
      "/a/", // trailing slash
      "/A/", // case insensitive with trailing slash
    ];

    for (const url of urls) {
      const body = await this.text(url, { redirect: "manual" });

      expect(body).toContain("Hello, A!");
    }
  });

  it("renders canonical unicode URLs without redirect", async function () {
    await this.write({
      path: "/grüße.txt",
      content: "Link: /grüße\nHello, Grüße!",
    });

    const body = await this.text("/grüße", { redirect: "manual" });

    expect(body).toContain("Hello, Grüße!");
  });

  it("does not crash when the URL contains malformed percent-encoding", async function () {
    await this.write({ path: "/malformed.txt", content: "Hello!" });

    let error;
    let res;

    try {
      res = await this.get("/%E0%A4%A", { redirect: "manual" });
    } catch (err) {
      error = err;
    }

    if (error) throw error;

    expect(res.status).toEqual(400);
  });

  it("resolves a permalink with a literal percent-encoded token after one decode", async function () {
    await this.write({
      path: "/encoded.txt",
      content: "Link: /a%2520b\nHello, encoded!",
    });

    const body = await this.text("/a%2520b", { redirect: "manual" });

    expect(body).toContain("Hello, encoded!");
  });

  it("adds dependency when URL is deduplicated during rename", async function () {
    await this.write({ path: "/a.txt", content: "Link: a\nHello, A!" });
    await this.write({ path: "/a1.txt", content: "Link: a\nHello, A1!" });

    const getEntryByPath = (path) => getEntry(this.blog.id, path);

    const secondEntry = await getEntryByPath("/a1.txt");

    expect(secondEntry.url).toEqual("/a-2");
    expect(secondEntry.dependencies).toContain("/a.txt");

    await this.remove("/a.txt");
    await this.write({ path: "/a1.txt", content: "Link: a\nHello, A1!" });

    const updatedEntry = await getEntryByPath("/a1.txt");

    expect(updatedEntry.url).toEqual("/a");
    expect(updatedEntry.dependencies).not.toContain("/a.txt");
  });
});
