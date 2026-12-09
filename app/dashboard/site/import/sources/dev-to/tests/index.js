describe("DEV importer", function () {
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const devTo = require("../index");
  const fakeFetch = require("../../../helper/tests/fake_fetch");
  const { rejection, dated } = fakeFetch;
  const zip = require("../../../helper/tests/zip");

  // An article as DEV's export has it (app/services/exporter/articles.rb)
  function article(fields) {
    return Object.assign(
      {
        title: "",
        slug: "",
        path: "",
        description: "",
        published: true,
        published_at: null,
        created_at: "2020-01-01T10:00:00.000Z",
        edited_at: null,
        canonical_url: null,
        main_image: null,
        cached_tag_list: "",
        body_markdown: "",
        processed_html: "",
      },
      fields
    );
  }

  it("takes DEV's front matter off a post and reads its tags", function () {
    expect(
      devTo.split(
        "---\ntitle: Hi\npublished: true\ntags: #ruby, #rails\n---\n\nBody\n"
      )
    ).toEqual({ body: "\nBody\n", tags: ["ruby", "rails"] });
    expect(devTo.split("No front matter\n---\nrule")).toEqual({
      body: "No front matter\n---\nrule",
      tags: [],
    });
  });

  it("writes DEV's liquid tags as addresses on lines of their own", function () {
    const result = devTo.liquid(
      "A\n{% embed https://www.youtube.com/watch?v=abc %}\n{% github ada/engine no-readme %}\n{% youtube dQw4w9WgXcQ %}\n{% details More %}\nB"
    );
    expect(result).toContain("\n\nhttps://www.youtube.com/watch?v=abc\n\n");
    expect(result).toContain("\n\nhttps://github.com/ada/engine\n\n");
    expect(result).toContain(
      "\n\nhttps://www.youtube.com/watch?v=dQw4w9WgXcQ\n\n"
    );
    expect(result).toContain("{% details More %}");
  });

  describe("import", function () {
    let directory, source, output;

    beforeEach(async function () {
      fakeFetch();
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "dev-import-"));
      source = path.join(directory, "devto-export-2026-12-09.zip");
      output = path.join(directory, "output");
    });

    afterEach(async function () {
      await fs.remove(directory);
    });

    const articles = () => [
      article({
        title: "Hello DEV",
        slug: "hello-dev-1a2b",
        description: "A first post",
        published_at: "2020-02-03T09:00:00.000Z",
        cached_tag_list: "webdev, beginners",
        main_image: "https://res.cloudinary.com/practicaldev/cover.png",
        body_markdown:
          "---\ntitle: Hello DEV\npublished: true\ntags: webdev, beginners\n---\n\nIt *begins*.\n\n## Code\n\n```js\nconst a = 1;\n```\n\n{% embed https://example.com/video %}\n",
      }),
      article({
        title: "Not yet",
        slug: "not-yet-temp-slug-8473",
        published: false,
        body_markdown:
          "---\ntitle: Not yet\npublished: false\ntags: draft\n---\n\nSoon.",
      }),
      article({ title: "Empty", slug: "empty-aaaa", body_markdown: "" }),
    ];

    it("writes articles and drafts from the zip, and never reads the comments", async function () {
      await zip(source, {
        "articles.json": JSON.stringify(articles()),
        "comments.json": "this is not json and is never read",
      });

      const result = await devTo(source, output, () => {});
      expect(result.imported).toBe(2);

      const post = await fs.readFile(
        dated(output, "2020-02-03T09:00:00.000Z", "Hello-DEV").file,
        "utf8"
      );
      expect(post).toContain(
        dated(output, "2020-02-03T09:00:00.000Z", "").date
      );
      expect(post).toContain("Link: /hello-dev-1a2b");
      expect(post).toContain("Tags: webdev, beginners");
      expect(post).toContain("Summary: A first post");
      expect(post).toContain("Thumbnail: ");
      expect(post).toContain("# Hello DEV");
      expect(post).toContain("*begins*");
      expect(post).toContain("const a = 1;");
      expect(post).toContain("https://example.com/video");
      expect(post).not.toContain("published: true");
      expect(post).not.toContain("{%");

      const draft = await fs.readFile(
        path.join(output, "Drafts", "Not-yet.txt"),
        "utf8"
      );
      expect(draft).toContain("Soon.");
      expect(draft).toContain("Tags: draft");
      expect(draft).not.toContain("Link:");
    });

    it("reads articles.json on its own", async function () {
      source = path.join(directory, "articles.json");
      await fs.outputFile(source, JSON.stringify(articles()));
      expect((await devTo(source, output, () => {})).imported).toBe(2);
    });

    it("explains an archive without articles", async function () {
      await zip(source, { "comments.json": "[]" });
      const error = await rejection(devTo(source, output, () => {}));
      expect(error.message).toMatch(/no articles\.json/);
    });
  });
});
