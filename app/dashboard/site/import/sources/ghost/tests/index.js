describe("Ghost importer", function () {
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const ghost = require("../index");
  const parse = require("../parse");
  const fakeFetch = require("../../../helper/tests/fake_fetch");
  const { rejection, dated } = fakeFetch;

  // The shape of a Ghost 5 export: db[0].data with join tables, __GHOST_URL__
  // for the site's own address, Lexical with rendered HTML beside it
  function exportOf(posts, extra = {}) {
    return {
      db: [
        {
          meta: { exported_on: 1710000000000, version: "5.82.0" },
          data: Object.assign(
            {
              posts,
              users: [
                { id: "u1", name: "Ada" },
                { id: "u2", name: "Grace" },
              ],
              tags: [
                { id: "t1", name: "Bread", visibility: "public" },
                { id: "t2", name: "#hidden", visibility: "internal" },
              ],
              posts_tags: [
                { post_id: "p1", tag_id: "t2", sort_order: 0 },
                { post_id: "p1", tag_id: "t1", sort_order: 1 },
              ],
              posts_authors: [
                { post_id: "p1", author_id: "u1", sort_order: 0 },
                { post_id: "p2", author_id: "u2", sort_order: 0 },
              ],
              posts_meta: [],
            },
            extra
          ),
        },
      ],
    };
  }

  const published = {
    id: "p1",
    title: "Rye starter",
    slug: "rye-starter",
    html: '<p>Feed it. <img src="__GHOST_URL__/content/images/2024/03/jar.jpg"></p><p><a href="__GHOST_URL__/about/">About</a></p>',
    lexical: '{"root":{"children":[],"type":"root"}}',
    feature_image: "__GHOST_URL__/content/images/2024/03/cover.jpg",
    type: "post",
    status: "published",
    visibility: "public",
    custom_excerpt: "How to keep a starter alive",
    created_at: "2024-03-10T09:00:00.000Z",
    updated_at: "2024-03-13T09:00:00.000Z",
    published_at: "2024-03-12T09:30:00.000Z",
  };

  it("reads posts, pages and drafts with their tags, authors and images", function () {
    const entries = parse(
      exportOf([
        published,
        {
          id: "p2",
          title: "About",
          slug: "about",
          html: "<p>We bake.</p>",
          type: "page",
          status: "published",
          published_at: "2023-01-05T08:00:00.000Z",
        },
        {
          id: "p3",
          title: "Unfinished",
          slug: "unfinished",
          html: null,
          mobiledoc:
            '{"version":"0.3.1","sections":[[1,"p",[[0,[],0,"Not finished."]]]]}',
          status: "draft",
        },
        { id: "p4", title: "Empty", lexical: '{"root":{"children":[]}}' },
      ]),
      "https://bakery.example"
    );

    expect(entries.map((entry) => entry.title)).toEqual([
      "Rye starter",
      "About",
      "Unfinished",
    ]);
    const [post, page, draft] = entries;
    expect(post.html).toContain(
      'src="https://bakery.example/content/images/2024/03/jar.jpg"'
    );
    expect(post.html).not.toContain("__GHOST_URL__");
    expect(post.permalink).toBe("/rye-starter/");
    expect(post.tags).toEqual(["Bread"]);
    expect(post.summary).toBe("How to keep a starter alive");
    expect(post.metadata).toEqual({
      thumbnail: "https://bakery.example/content/images/2024/03/cover.jpg",
      author: "Ada",
    });
    expect(post.dateStamp).toBe(Date.parse("2024-03-12T09:30:00.000Z"));
    expect(page.page).toBe(true);
    expect(page.metadata.author).toBe("Grace");
    expect(draft.draft).toBe(true);
    expect(draft.html).toBe("<p>Not finished.</p>");
  });

  it("reads Ghost 1 exports, where a page is page: 1 and there's one author", function () {
    const [entry] = parse({
      db: [
        {
          data: {
            posts: [
              {
                id: "1",
                title: "Old",
                slug: "old",
                html: "<p>x</p>",
                page: 1,
                status: "published",
              },
            ],
            users: [{ id: "u", name: "Solo" }],
            posts_authors: [{ post_id: "1", author_id: "u" }],
          },
        },
      ],
    });
    expect(entry.page).toBe(true);
    expect(entry.metadata.author).toBeUndefined();
  });

  it("parses the site's address and refuses what isn't an export", function () {
    expect(parse.parseSiteURL("bakery.example/blog/")).toBe(
      "https://bakery.example/blog"
    );
    expect(parse.parseSiteURL("")).toBe("");
    expect(() => parse.parseSiteURL("not a site")).toThrow();
    expect(() => parse({ hello: "world" })).toThrowError(/Ghost export/);
  });

  describe("import", function () {
    let directory;

    beforeEach(async function () {
      fakeFetch();
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "ghost-import-"));
    });

    afterEach(async function () {
      await fs.remove(directory);
    });

    it("writes Markdown with metadata, and asks for the site's address when it needs it", async function () {
      const source = path.join(directory, "export.json");
      const output = path.join(directory, "output");
      await fs.writeJson(source, exportOf([published]));

      expect(
        (await rejection(ghost(source, output, () => {}))).message
      ).toMatch(/Enter its address/);

      await ghost(source, output, () => {}, {
        siteURL: "https://bakery.example",
      });

      const post = await fs.readFile(
        dated(output, published.published_at, "rye-starter").file,
        "utf8"
      );
      expect(post).toContain(dated(output, published.published_at, "").date);
      expect(post).toContain("Tags: Bread");
      expect(post).toContain("Link: /rye-starter/");
      expect(post).toContain("Summary: How to keep a starter alive");
      expect(post).toContain("# Rye starter");
      expect(post).toContain("[About](https://bakery.example/about/)");
    });

    it("resolves the paths Ghost before 4.0 wrote for its own images", async function () {
      const source = path.join(directory, "export.json");
      const output = path.join(directory, "output");
      await fs.writeJson(
        source,
        exportOf([
          Object.assign({}, published, {
            html: '<p><img src="/content/images/2019/01/a.jpg"><a href="#top">top</a></p>',
            feature_image: "/content/images/2019/01/cover.jpg",
          }),
        ])
      );

      const error = await rejection(ghost(source, output, () => {}));
      expect(error.message).toMatch(/Enter its address/);

      const entries = parse(require(source), "https://old.example/blog");
      expect(entries[0].metadata.thumbnail).toBe(
        "https://old.example/content/images/2019/01/cover.jpg"
      );

      await ghost(source, output, () => {}, {
        siteURL: "https://old.example",
      });
      const post = await fs.readFile(
        dated(output, published.published_at, "rye-starter").file,
        "utf8"
      );
      expect(post).toContain(
        "![](https://old.example/content/images/2019/01/a.jpg)"
      );
      expect(post).toContain("[top](#top)");
    });

    it("keeps a draft page out of Pages", async function () {
      const source = path.join(directory, "export.json");
      const output = path.join(directory, "output");
      await fs.writeJson(
        source,
        exportOf([
          {
            id: "p9",
            title: "Menu",
            slug: "menu",
            html: "<p>Soon.</p>",
            type: "page",
            status: "draft",
          },
        ])
      );
      await ghost(source, output, () => {});
      expect(await fs.pathExists(path.join(output, "Drafts", "menu.txt"))).toBe(
        true
      );
      expect(await fs.pathExists(path.join(output, "Pages"))).toBe(false);
    });

    it("refuses a file that isn't JSON", async function () {
      const source = path.join(directory, "export.json");
      await fs.writeFile(source, "<html>");
      const error = await rejection(
        ghost(source, path.join(directory, "output"), () => {})
      );
      expect(error.message).toMatch(/isn't valid JSON/);
    });
  });
});
