describe("Medium importer", function () {
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const medium = require("../index");
  const fakeFetch = require("../../../helper/tests/fake_fetch");
  const { rejection, dated } = fakeFetch;
  const zip = require("../../../helper/tests/zip");

  // The page Medium's export has for each story
  function page({ title, subtitle, body, published, canonical }) {
    return `<!DOCTYPE html><html><head><title>${title}</title><style>body{}</style></head><body><article class="h-entry">
<header><h1 class="p-name">${title}</h1></header>
<section data-field="subtitle" class="p-summary">${subtitle || ""}</section>
<section data-field="body" class="e-content"><section name="a1" class="section section--body section--first"><div class="section-divider"><hr class="section-divider"></div><div class="section-content"><div class="section-inner sectionLayout--insetColumn">
<h3 name="b1" class="graf graf--h3 graf--leading graf--title">${title}</h3>
${subtitle ? `<h4 name="b2" class="graf graf--h4 graf--subtitle">${subtitle}</h4>` : ""}
${body}
</div></div></section></section>
<footer><p>${published ? `By <a href="https://medium.com/@ada" class="p-author h-card">Ada</a> on <a href="https://medium.com/p/1a2b"><time class="dt-published" datetime="${published}">a date</time></a>.` : ""}</p>${canonical ? `<p><a href="${canonical}" class="p-canonical">Canonical link</a></p>` : ""}<p>Exported from <a href="https://medium.com">Medium</a> on November 30, 2026.</p></footer></article></body></html>`;
  }

  it("reads what a story's file name says", function () {
    expect(
      medium.fromName("posts/2019-01-02_Hello-World-1a2b3c4d5e6f.html")
    ).toEqual({
      date: "2019-01-02",
      slug: "Hello-World-1a2b3c4d5e6f",
      draft: false,
    });
    expect(medium.fromName("posts/draft_Later-9f8e7d6c5b4a.html")).toEqual({
      slug: "Later-9f8e7d6c5b4a",
      draft: true,
    });
    expect(
      medium.permalink("https://medium.com/@ada/hello-world-1a2b3c4d5e6f")
    ).toBe("/hello-world-1a2b3c4d5e6f");
  });

  describe("import", function () {
    let directory, source, output;

    beforeEach(async function () {
      fakeFetch();
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "medium-import-"));
      source = path.join(directory, "medium-export.zip");
      output = path.join(directory, "output");
    });

    afterEach(async function () {
      await fs.remove(directory);
    });

    it("writes stories and drafts, without the title and subtitle Medium repeats", async function () {
      await zip(source, {
        "README.html": "<p>Your data</p>",
        "profile/profile.html": "<p>Ada</p>",
        "posts/2019-01-02_Hello-World-1a2b3c4d5e6f.html": page({
          title: "Hello World",
          subtitle: "A first story",
          body: '<p name="c1" class="graf graf--p">It begins.</p><figure class="graf graf--figure"><img class="graf-image" src="https://cdn-images-1.medium.com/max/800/1*abc.jpeg"><figcaption>A photo</figcaption></figure>',
          published: "2019-01-02T10:00:00.000Z",
          canonical: "https://medium.com/@ada/hello-world-1a2b3c4d5e6f",
        }),
        "posts/draft_Later-9f8e7d6c5b4a.html": page({
          title: "Later",
          body: '<p class="graf graf--p">Not yet.</p>',
        }),
        "posts/draft_Empty-000000000000.html": page({ title: "", body: "" }),
      });

      const result = await medium(source, output, () => {});
      expect(result.imported).toBe(2);
      const written = require("../../../helper/walk")(output)
        .map((file) => path.relative(output, file))
        .sort();
      expect(written).toContain(
        path.relative(
          output,
          dated(output, "2019-01-02T10:00:00.000Z", "Hello-World-1a2b3c4d5e6f")
            .file
        )
      );

      const story = await fs.readFile(
        dated(output, "2019-01-02T10:00:00.000Z", "Hello-World-1a2b3c4d5e6f")
          .file,
        "utf8"
      );
      expect(story).toContain(
        dated(output, "2019-01-02T10:00:00.000Z", "").date
      );
      expect(story).toContain("Link: /hello-world-1a2b3c4d5e6f");
      expect(story).toContain("Summary: A first story");
      expect(story).toContain("# Hello World");
      expect(story).toContain("It begins.");
      expect(story).toContain(
        "![](https://cdn-images-1.medium.com/max/800/1*abc.jpeg)"
      );
      expect(story.match(/Hello World/g).length).toBe(1);
      expect(story).not.toContain("Exported from");

      const draft = await fs.readFile(
        path.join(output, "Drafts", "Later-9f8e7d6c5b4a.txt"),
        "utf8"
      );
      expect(draft).toContain("Not yet.");
    });

    it("explains an archive without stories", async function () {
      await zip(source, { "README.html": "hi" });
      const error = await rejection(medium(source, output, () => {}));
      expect(error.message).toMatch(/no posts folder/);
    });
  });
});
