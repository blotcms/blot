describe("Hashnode importer", function () {
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const hashnode = require("../index");
  const fakeFetch = require("../../../helper/tests/fake_fetch");
  const { rejection, dated } = fakeFetch;

  // A post as Hashnode's export has it
  function post(fields) {
    return Object.assign(
      {
        _id: "695ac79c4cac95f11ed7b4c5",
        id: "695ac79c4cac95f11ed7b4c5",
        slug: "",
        title: "",
        brief: "",
        dateAdded: "2024-01-15T10:00:00.000Z",
        createdAt: "2024-01-15T10:00:00.000Z",
        updatedAt: "2024-01-16T10:00:00.000Z",
        coverImage: "",
        contentMarkdown: "",
        content: "",
        tags: [],
        isActive: true,
        draft: "695ac6a74cac95f11ed7b4ba",
      },
      fields
    );
  }

  it("tidies what Hashnode adds to Markdown", function () {
    expect(
      hashnode.tidy(
        '![A cat](https://cdn.hashnode.com/cat.png align="center")\n![](<https://cdn.hashnode.com/a b.png> align="left")\n![Dog](https://cdn.hashnode.com/dog.png =300x)\n\n%[https://youtu.be/abc123]\n'
      )
    ).toBe(
      "![A cat](https://cdn.hashnode.com/cat.png)\n![](<https://cdn.hashnode.com/a b.png>)\n![Dog](https://cdn.hashnode.com/dog.png)\n\n\nhttps://youtu.be/abc123\n\n"
    );
  });

  it("keeps tag names and leaves out Hashnode's ids", function () {
    expect(
      hashnode.tagList([
        "javascript",
        "56744723958ef13879b954e0",
        { name: "Web Dev", slug: "web-dev" },
        "javascript",
      ])
    ).toEqual(["javascript", "Web Dev"]);
  });

  describe("import", function () {
    let directory, source, output;

    beforeEach(async function () {
      fakeFetch();
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "hashnode-import-"));
      source = path.join(directory, "hashnode-export.json");
      output = path.join(directory, "output");
    });

    afterEach(async function () {
      await fs.remove(directory);
    });

    it("writes posts, and an inactive one as a draft", async function () {
      await fs.outputFile(
        source,
        JSON.stringify({
          posts: [
            post({
              title: "Hello Hashnode",
              slug: "hello-hashnode",
              subtitle: "A first post",
              brief: "Hello and welcome",
              tags: ["javascript", "56744723958ef13879b954e0"],
              coverImage: "https://cdn.hashnode.com/res/cover.png",
              contentMarkdown:
                'Hello *world*.\n\n![A cat](https://cdn.hashnode.com/cat.png align="center")\n\n```js\nconst a = 1;\n```\n\n%[https://youtu.be/abc123]\n',
              content: "<p>Hello <em>world</em>.</p>",
            }),
            post({
              title: "Not live",
              slug: "not-live",
              isActive: false,
              contentMarkdown: "Soon.",
            }),
            post({
              title: "Old export",
              slug: "old-export",
              dateAdded: "2019-05-06T10:00:00.000Z",
              content: "<p>Only <b>HTML</b> here.</p>",
            }),
            post({ title: "Empty", slug: "empty" }),
          ],
        })
      );

      const result = await hashnode(source, output, () => {});
      expect(result.imported).toBe(3);

      const written = await fs.readFile(
        dated(output, "2024-01-15T10:00:00.000Z", "Hello-Hashnode").file,
        "utf8"
      );
      expect(written).toContain(
        dated(output, "2024-01-15T10:00:00.000Z", "").date
      );
      expect(written).toContain("Link: /hello-hashnode");
      expect(written).toContain("Tags: javascript\n");
      expect(written).toContain("Summary: A first post");
      expect(written).toContain("Thumbnail: ");
      expect(written).toContain("# Hello Hashnode");
      expect(written).toContain("*world*");
      expect(written).toContain("![A cat](https://cdn.hashnode.com/cat.png)");
      expect(written).toContain("const a = 1;");
      expect(written).toContain("https://youtu.be/abc123");
      expect(written).not.toContain("align=");

      const draft = await fs.readFile(
        path.join(output, "Drafts", "Not-live.txt"),
        "utf8"
      );
      expect(draft).toContain("Soon.");

      const old = await fs.readFile(
        dated(output, "2019-05-06T10:00:00.000Z", "Old-export").file,
        "utf8"
      );
      expect(old).toContain("**HTML**");
    });

    it("explains a file that isn't an export", async function () {
      await fs.outputFile(source, JSON.stringify({ hello: "world" }));
      expect(
        (await rejection(hashnode(source, output, () => {}))).message
      ).toMatch(/doesn't look like a Hashnode export/);

      await fs.outputFile(source, "not json");
      expect(
        (await rejection(hashnode(source, output, () => {}))).message
      ).toMatch(/isn't valid JSON/);
    });
  });
});
