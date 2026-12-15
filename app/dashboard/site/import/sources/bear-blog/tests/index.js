describe("Bear Blog importer", function () {
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const bearBlog = require("../index");
  const { rows, entry, tags, time } = require("../parse");
  const fakeFetch = require("../../../helper/tests/fake_fetch");
  const { rejection, dated } = fakeFetch;

  // Built the way Bear Blog's export writes it (blogs/utils/csv.py): a byte
  // order mark, column names with spaces, Python's True and False and
  // datetimes, and all tags as JSON
  const HEADER =
    "uid,title,slug,alias,published date,all tags,publish,discoverable,is page,content,canonical url,meta description,meta image,lang,class name,first published at";
  const CSV =
    "﻿" +
    [
      HEADER,
      'aB3dE,"Film, again",film-again,old-film,2024-03-01 12:30:00+00:00,"[""film"", ""photos""]",True,True,False,"My *first* roll.\nSecond line.\n\n![shot](https://img.example/roll.png)",,A roll of film,https://img.example/cover.png,en,,2024-03-01 12:30:00+00:00',
      'cD4eF,About,about,,2024-01-01 09:00:00.250000+00:00,[],True,False,True,"I write here.",,,,,,2024-01-01 09:00:00+00:00',
      "eF5gH,Half a thought,half-a-thought,,,[],False,True,False,Not yet.,,,,,,",
      'gH6iJ,,,,2024-05-01 10:00:00+00:00,[],True,True,False,"A quick thought about the sea and sky, with a link https://example.com/x",,,,,,2024-05-01 10:00:00+00:00',
    ].join("\r\n");

  it("reads the export's rows into entries", function () {
    const [post, page, draft, untitled] = rows(CSV).map(entry);

    expect(post.title).toBe("Film, again");
    expect(post.slug).toBe("film-again");
    expect(post.permalink).toBe("/film-again");
    expect(post.tags).toEqual(["film", "photos"]);
    expect(post.summary).toBe("A roll of film");
    expect(post.dateStamp).toBe(Date.parse("2024-03-01T12:30:00Z"));
    expect(post.draft).toBe(false);
    expect(post.page).toBe(false);
    expect(post.html).toContain("<em>first</em>");
    expect(post.metadata).toEqual({
      thumbnail: "https://img.example/cover.png",
    });

    expect(page.page).toBe(true);
    expect(page.draft).toBe(false);
    expect(page.dateStamp).toBe(Date.parse("2024-01-01T09:00:00.250Z"));

    expect(draft.draft).toBe(true);
    expect(draft.dateStamp).toBeUndefined();

    expect(untitled.title).toBe("");
    expect(untitled.slug).toBe("A quick thought about the sea");
    expect(untitled.permalink).toBeUndefined();
  });

  it("reads the older column names", function () {
    const [post] = rows(
      "title,slug,published date,make discoverable,is page,publish,content\nHi,hi,2020-05-11 14:20:00+00:00,True,False,True,Hello"
    ).map(entry);
    expect(post.title).toBe("Hi");
    expect(post.draft).toBe(false);
  });

  it("reads tags and dates leniently", function () {
    expect(tags('["b", "a", "b"]')).toEqual(["b", "a"]);
    expect(tags("['x', 'y']")).toEqual(["x", "y"]);
    expect(tags("")).toEqual([]);
    expect(time("2024-03-01 12:30:00")).toBe(
      Date.parse("2024-03-01T12:30:00Z")
    );
    expect(time("nonsense")).toBeUndefined();
  });

  it("refuses a CSV from something else", function () {
    expect(() => rows("id,name\n1,x")).toThrowError(/Bear Blog/);
  });

  describe("import", function () {
    let directory, source, output;

    beforeEach(async function () {
      fakeFetch();
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "bear-blog-"));
      source = path.join(directory, "data.csv");
      output = path.join(directory, "output");
    });

    afterEach(async function () {
      await fs.remove(directory);
    });

    it("writes posts, pages and drafts as Markdown", async function () {
      await fs.writeFile(source, CSV);

      const result = await bearBlog(source, output, () => {});
      expect(result.imported).toBe(4);

      const post = await fs.readFile(
        dated(output, "2024-03-01T12:30:00Z", "film-again").file,
        "utf8"
      );
      expect(post).toContain("Link: /film-again");
      expect(post).toContain("Tags: film, photos");
      expect(post).toContain("Summary: A roll of film");
      expect(post).toContain("Thumbnail:");
      expect(post).toContain("# Film, again");
      expect(post).toContain("My *first* roll.");

      expect(await fs.pathExists(path.join(output, "Pages", "about.txt"))).toBe(
        true
      );
      expect(
        await fs.pathExists(path.join(output, "Drafts", "half-a-thought.txt"))
      ).toBe(true);
    });

    it("explains a file that isn't a Bear Blog export", async function () {
      await fs.writeFile(source, "just some text");
      const error = await rejection(bearBlog(source, output, () => {}));
      expect(error.message).toMatch(/Bear Blog/);
    });

    it("explains an export with no posts", async function () {
      await fs.writeFile(source, HEADER + "\n");
      const error = await rejection(bearBlog(source, output, () => {}));
      expect(error.message).toMatch(/No posts or pages found|Bear Blog/);
    });
  });
});
