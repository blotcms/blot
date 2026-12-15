describe("Write.as importer", function () {
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const writeAs = require("../index");
  const { entries, splitTitle } = require("../parse");
  const fakeFetch = require("../../../helper/tests/fake_fetch");
  const { rejection, dated } = fakeFetch;

  // The shape of WriteFreely's full export (compileFullExport in export.go)
  const EXPORT = {
    username: "ada",
    email: "ada@example.com",
    created: "2020-01-01T00:00:00Z",
    collections: [
      {
        alias: "ada",
        title: "Ada's notes",
        url: "https://ada.write.as/",
        style_sheet: "body { color: red }",
        total_posts: 3,
        posts: [
          {
            id: "p1",
            slug: "first-roll",
            title: "First roll",
            body: "My *first* roll.\nSecond line.\n\n![shot](https://img.example/roll.png)\n\n#film #ada",
            created: "2021-03-21T15:02:11Z",
            updated: "2021-03-22T10:00:00Z",
            tags: ["film", "ada", "film"],
          },
          {
            id: "p2",
            slug: "a-quick-thought-about-the-sea-and-sky",
            title: "",
            body: "A quick thought about the sea and sky, with a link https://example.com/x",
            created: "2021-04-01T10:00:00Z",
            updated: "2021-04-01T10:00:00Z",
            tags: null,
          },
          {
            id: "p3",
            slug: "from-a-heading",
            title: "",
            body: "# From a heading\n\nBody text.",
            created: "2021-05-01T10:00:00Z",
            tags: [],
          },
        ],
      },
      {
        alias: "notes",
        title: "Notes",
        url: "https://write.as/notes/",
        posts: [
          {
            id: "p4",
            slug: "elsewhere",
            title: "Elsewhere",
            body: "Under a path.",
            created: "2021-06-01T10:00:00Z",
          },
        ],
      },
    ],
    posts: [
      {
        id: "abc123",
        slug: null,
        title: "Unpublished",
        body: "Never in a blog.",
        created: "2022-01-01T10:00:00Z",
        updated: "2022-01-01T10:00:00Z",
        tags: [],
      },
    ],
  };

  it("reads each blog's posts and the posts in no blog", function () {
    const [first, quick, heading, elsewhere, draft] = entries(EXPORT);

    expect(first.title).toBe("First roll");
    expect(first.permalink).toBe("/first-roll");
    expect(first.tags).toEqual(["film", "ada"]);
    expect(first.dateStamp).toBe(Date.parse("2021-03-21T15:02:11Z"));
    expect(first.updated).toBe(Date.parse("2021-03-22T10:00:00Z"));
    expect(first.draft).toBe(false);
    expect(first.html).toContain("<em>first</em>");
    expect(first.html).toContain("roll.<br>Second line.");
    expect(first.html).toContain('<img src="https://img.example/roll.png"');

    // No title: named after the first words, not the long slug
    expect(quick.title).toBe("");
    expect(quick.slug).toBe("A quick thought about the sea");
    expect(quick.permalink).toBe("/a-quick-thought-about-the-sea-and-sky");
    expect(quick.tags).toEqual([]);

    expect(heading.title).toBe("From a heading");
    expect(heading.html).not.toContain("From a heading");

    // A blog at write.as/notes keeps its path
    expect(elsewhere.permalink).toBe("/notes/elsewhere");

    expect(draft.draft).toBe(true);
    expect(draft.permalink).toBe("/abc123");
  });

  it("takes a title from a first line heading only when there is none", function () {
    expect(splitTitle({ title: "Own", body: "# Other\n\nx" })).toEqual({
      title: "Own",
      body: "# Other\n\nx",
    });
    expect(splitTitle({ title: "", body: "## Not it\n\nx" }).title).toBe("");
  });

  describe("import", function () {
    let directory, source, output;

    beforeEach(async function () {
      fakeFetch();
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "write-as-"));
      source = path.join(directory, "export.json");
      output = path.join(directory, "output");
    });

    afterEach(async function () {
      await fs.remove(directory);
    });

    it("writes Markdown posts, with the posts in no blog as drafts", async function () {
      await fs.writeFile(source, JSON.stringify(EXPORT));

      const result = await writeAs(source, output, () => {});
      expect(result.imported).toBe(5);

      const post = await fs.readFile(
        dated(output, "2021-03-21T15:02:11Z", "First-roll").file,
        "utf8"
      );
      expect(post).toContain("Link: /first-roll");
      expect(post).toContain("Tags: film, ada");
      expect(post).toContain("# First roll");
      expect(post).toContain("My *first* roll.");

      const draft = await fs.readFile(
        path.join(output, "Drafts", "Unpublished.txt"),
        "utf8"
      );
      expect(draft).toContain("Never in a blog.");
      expect(draft).not.toContain("ada@example.com");
    });

    it("explains a file that isn't JSON", async function () {
      await fs.writeFile(source, "<xml/>");
      const error = await rejection(writeAs(source, output, () => {}));
      expect(error.message).toMatch(/isn't valid JSON/);
    });

    it("explains JSON from something else", async function () {
      await fs.writeFile(source, JSON.stringify([{ id: 1 }]));
      const error = await rejection(writeAs(source, output, () => {}));
      expect(error.message).toMatch(/doesn't look like a Write.as/);
    });

    it("explains an export with no posts", async function () {
      await fs.writeFile(
        source,
        JSON.stringify({ collections: [], posts: [] })
      );
      const error = await rejection(writeAs(source, output, () => {}));
      expect(error.message).toMatch(/No posts found/);
    });
  });
});
