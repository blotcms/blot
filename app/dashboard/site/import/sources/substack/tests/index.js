describe("Substack importer", function () {
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const substack = require("../index");
  const { rows, entry } = require("../parse");
  const fakeFetch = require("../../../helper/tests/fake_fetch");
  const { rejection, dated } = fakeFetch;
  const zip = require("../../../helper/tests/zip");

  const CSV = [
    "post_id,post_date,is_published,email_sent_at,inbox_sent_at,type,audience,title,subtitle,podcast_url",
    '101.film-again,2025-03-21T15:02:11.284Z,true,2025-03-21T15:02:12.000Z,,newsletter,everyone,"Film, again","Season two, ""finally""",',
    "102.members-loaf,2025-04-01T10:00:00.000Z,true,,,newsletter,only_paid,The members' loaf,,",
    "103.episode-one,2025-05-01T10:00:00.000Z,true,,,podcast,everyone,Episode one,,https://example.com/ep1.mp3",
    "104.unfinished,,false,,,newsletter,everyone,,,",
    "105.a-thread,2025-06-01T10:00:00.000Z,true,,,thread,everyone,A thread,,",
  ].join("\n");

  const BODY =
    '<p>My first roll.</p><div class="captioned-image-container"><figure><a class="image-link image2" href="https://substackcdn.com/image/fetch/f_auto/https%3A%2F%2Fs3.example%2Froll.heic"><div class="image2-inset"><picture><source type="image/webp" srcset="https://substackcdn.com/w_424/roll.webp 424w"><img src="https://s3.example/roll.heic" srcset="https://substackcdn.com/w_424/roll.heic 424w" data-attrs="{}"></picture><div class="image-link-expand"><button><svg></svg></button></div></div></a><figcaption class="image-caption">The first shot</figcaption></figure></div>' +
    '<p class="button-wrapper" data-component-name="ButtonCreateButton"><a class="button primary" href="https://film.substack.com/subscribe?"><span>Subscribe now</span></a></p>' +
    '<p class="button-wrapper" data-component-name="ButtonCreateButton"><a class="button primary" href="https://shop.example/prints"><span>Buy a print</span></a></p>' +
    '<div class="embedded-post-wrap" data-attrs="{&quot;url&quot;:&quot;https://other.example/p/hello&quot;,&quot;title&quot;:&quot;Hello there&quot;}" data-component-name="EmbeddedPostToDOM"><div>card</div></div>' +
    '<div class="poll-embed" data-component-name="PollToDOM"></div>' +
    '<div class="subscription-widget-wrap-editor" data-component-name="SubscribeWidgetToDOM"><div class="subscription-widget"><div class="preamble"><p class="cta-caption">Thanks for reading! Subscribe for free.</p></div><form><input type="email"><input type="submit" value="Subscribe"></form></div></div>';

  it("reads posts.csv into entries", function () {
    const [first, paid, podcast, draft] = rows(CSV).map((row) =>
      entry(row, "<p>x</p>")
    );
    expect(first.title).toBe("Film, again");
    expect(first.summary).toBe('Season two, "finally"');
    expect(first.permalink).toBe("/p/film-again");
    expect(first.slug).toBe("film-again");
    expect(first.dateStamp).toBe(Date.parse("2025-03-21T15:02:11.284Z"));
    expect(first.draft).toBe(false);
    expect(paid.metadata).toEqual({ audience: "only_paid" });
    expect(podcast.html).toContain(
      '<audio controls src="https://example.com/ep1.mp3"></audio>'
    );
    expect(draft.draft).toBe(true);
    expect(draft.dateStamp).toBeUndefined();
  });

  it("refuses a posts.csv from something else", function () {
    expect(() => rows("id,title\n1,x")).toThrowError(/post_id/);
  });

  describe("import", function () {
    let directory, source, output;

    beforeEach(async function () {
      fakeFetch();
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "substack-import-"));
      source = path.join(directory, "export.zip");
      output = path.join(directory, "output");
    });

    afterEach(async function () {
      await fs.remove(directory);
    });

    it("writes each post without Substack's widgets, and never reads the subscriber list", async function () {
      const sandbox = require("sandbox");
      spyOn(sandbox, "run").and.callThrough();

      await zip(source, {
        "posts.csv": CSV,
        "posts/101.film-again.html": BODY,
        "posts/102.members-loaf.html": "<p>For members.</p>",
        "posts/103.episode-one.html": "<p>Show notes.</p>",
        "posts/104.unfinished.html": "<p>Half a thought.</p>",
        "email_list.film.csv": "email\nreader@example.com",
        "posts/101.film-again.opens.csv": "email\nreader@example.com",
      });

      const result = await substack(source, output, () => {});
      expect(result.imported).toBe(4);

      const post = await fs.readFile(
        dated(output, "2025-03-21T15:02:11.284Z", "film-again").file,
        "utf8"
      );
      expect(post).toContain("Link: /p/film-again");
      expect(post).toContain('Summary: Season two, "finally"');
      expect(post).toContain("# Film, again");
      expect(post).toContain("My first roll.");
      expect(post).toContain(
        "![](https://substackcdn.com/image/fetch/f_auto/https%3A%2F%2Fs3.example%2Froll.heic)"
      );
      expect(post).toContain("The first shot");
      expect(post).toContain("[Buy a print](https://shop.example/prints)");
      expect(post).toContain("[Hello there](https://other.example/p/hello)");
      expect(post).not.toContain("Subscribe");
      expect(post).not.toContain("srcset");

      expect(
        await fs.pathExists(path.join(output, "Drafts", "unfinished.txt"))
      ).toBe(true);

      const unzipped = sandbox.run.calls
        .allArgs()
        .filter(([job]) => job === "unzip")
        .map(([, args]) => args.only);
      expect(unzipped.flat()).not.toContain("email_list.film.csv");
      expect(unzipped.flat()).not.toContain("posts/101.film-again.opens.csv");
    });

    it("skips a post too big for the sandbox to read, and imports the rest", async function () {
      await zip(source, {
        "posts.csv": CSV,
        "posts/101.film-again.html":
          "<p>" + "x".repeat(3 * 1024 * 1024) + "</p>",
        "posts/102.members-loaf.html": "<p>For members.</p>",
      });
      const result = await substack(source, output, () => {});
      expect(result.imported).toBe(1);
      expect(result.failures).toEqual(["Film, again"]);
    });

    it("explains an archive without posts.csv", async function () {
      await zip(source, { "README.txt": "hi" });
      const error = await rejection(substack(source, output, () => {}));
      expect(error.message).toMatch(/no posts.csv/);
    });

    it("explains a file that isn't a zip", async function () {
      await fs.writeFile(source, "not a zip");
      const error = await rejection(substack(source, output, () => {}));
      expect(error.message).toMatch(/isn't a zip archive/);
    });
  });
});
