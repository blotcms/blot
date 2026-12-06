describe("wikilinks plugin", function () {
  require("./util/setup")();

  it("will convert wikilinks if plugin is enabled", async function () {
    const contents = "A [[wikilink]]";
    const path = "/hello.txt";
    const html = '<p>A <a href="wikilink" class="wikilink">wikilink</a></p>';

    this.blog.plugins.wikilinks = { enabled: true, options: {} };
    await this.buildAndCheck({ path, contents }, { html });
  });

  it("will convert multiple wikilinks on one line", async function () {
    const contents = "A [[wikilink]] and [[another]]";
    const path = "/hello.txt";
    const html =
      '<p>A <a href="wikilink" class="wikilink">wikilink</a> and <a href="another" class="wikilink">another</a></p>';

    this.blog.plugins.wikilinks = { enabled: true, options: {} };
    await this.buildAndCheck({ path, contents }, { html });
  });

  it("will ignore wikilinks spanning multiple lines", async function () {
    const contents = "[[wiki\n\nhey]]";
    const path = "/hello.txt";
    const html = "<p>[[wiki</p>\n<p>hey]]</p>";

    this.blog.plugins.wikilinks = { enabled: true, options: {} };
    await this.buildAndCheck({ path, contents }, { html });
  });

  it("will convert wikilinks inside other nodes", async function () {
    const contents = "- A **[[wikilink]]** in a list";
    const path = "/hello.txt";
    const html =
      '<ul>\n<li>A <strong><a href="wikilink" class="wikilink">wikilink</a></strong> in a list</li>\n</ul>';

    this.blog.plugins.wikilinks = { enabled: true, options: {} };
    await this.buildAndCheck({ path, contents }, { html });
  });

  it("will convert wikilinks whose text is affected by the typeset plugin", async function () {
    const contents = "[[Wikilink CNN acronym]]";
    const path = "/hello.txt";
    const html = `<p><a href="Wikilink CNN acronym" class="wikilink">Wikilink <span class="small-caps">CNN</span> acronym</a></p>`;

    this.blog.plugins.wikilinks = { enabled: true, options: {} };
    this.blog.plugins.typeset = { enabled: true, options: { smallCaps: true } };
    await this.buildAndCheck({ path, contents }, { html });
  });

  it("will normalize same-page heading anchors", async function () {
    const contents = "# Heading Here\n\nSee [[#Heading Here]].";
    const path = "/hello.txt";
    const html =
      '<h1 id="heading-here">Heading Here</h1>\n<p>See <a href="#heading-here" class="wikilink">Heading Here</a>.</p>';

    this.blog.plugins.wikilinks = { enabled: true, options: {} };
    await this.buildAndCheck({ path, contents }, { html });
  });

  it("will match heading anchors without an explicit hash", async function () {
    const contents = "# Heading Here\n\nSee [[Heading Here]].";
    const path = "/hello.txt";
    const html =
      '<h1 id="heading-here">Heading Here</h1>\n<p>See <a href="#heading-here" class="wikilink">Heading Here</a>.</p>';

    this.blog.plugins.wikilinks = { enabled: true, options: {} };
    await this.buildAndCheck({ path, contents }, { html });
  });

  it("will match heading links to custom ids", async function () {
    const contents =
      '<h2 id="headinghere">Heading Here</h2>\n\nSee [[#Heading Here]].';
    const path = "/hello.txt";
    const html = `<h2 id="headinghere">
Heading Here
</h2>
<p>See <a href="#headinghere" class="wikilink">Heading Here</a>.</p>`;

    this.blog.plugins.wikilinks = { enabled: true, options: {} };
    await this.buildAndCheck({ path, contents }, { html });
  });

  it("will match heading links to explicit ids", async function () {
    const contents =
      '<h2 id="heading-here">Heading Here</h2>\n\nSee [[heading-here]].';
    const path = "/hello.txt";
    const html = `<h2 id="heading-here">
Heading Here
</h2>
<p>See <a href="#heading-here" class="wikilink">Heading Here</a>.</p>`;

    this.blog.plugins.wikilinks = { enabled: true, options: {} };
    await this.buildAndCheck({ path, contents }, { html });
  });

  it("will match heading links to explicit ids with hash", async function () {
    const contents =
      '<h2 id="heading-here">Heading Here</h2>\n\nSee [[#heading-here]].';
    const path = "/hello.txt";
    const html = `<h2 id="heading-here">
Heading Here
</h2>
<p>See <a href="#heading-here" class="wikilink">Heading Here</a>.</p>`;

    this.blog.plugins.wikilinks = { enabled: true, options: {} };
    await this.buildAndCheck({ path, contents }, { html });
  });

  it("will match heading links to nested anchors", async function () {
    const contents =
      '<h3><a id="h.abc123"></a>Heading From Docs</h3>\n\nSee [[#Heading From Docs]].';
    const path = "/hello.txt";
    const html = `<h3>
<a id="h.abc123"></a>Heading From Docs
</h3>
<p>See <a href="#h.abc123" class="wikilink">Heading From Docs</a>.</p>`;

    this.blog.plugins.wikilinks = { enabled: true, options: {} };
    await this.buildAndCheck({ path, contents }, { html });
  });

  // Regression test for https://blot.im/questions/2670 - a wikilink to a
  // same-page anchor with no matching heading used to be reported as
  // breaking the build ("File is not a post or page"). The build should
  // succeed and the unresolved link should be left in place.
  it("will not break the build for an unresolved same-page anchor", async function () {
    const contents =
      "Hello world\n\nSee [[#missing-heading]] and [[#text]] here.";
    const path = "/hello.txt";
    const html =
      '<p>Hello world</p>\n<p>See <a href="#missing-heading" class="wikilink">#missing-heading</a> and <a href="#text" class="wikilink">#text</a> here.</p>';

    this.blog.plugins.wikilinks = { enabled: true, options: {} };
    await this.buildAndCheck({ path, contents }, { html });
  });

  it("will convert wikilinks next to ignored nodes", async function () {
    const contents =
      "<script>console.log('hey');</script>\n\nA **[[wikilink elsewhere]]** ";
    const path = "/hello.txt";
    const html = `<script>console.log('hey');</script>\n<p>A <strong><a href="wikilink elsewhere" class="wikilink">wikilink elsewhere</a></strong></p>`;

    this.blog.plugins.wikilinks = { enabled: true, options: {} };
    await this.buildAndCheck({ path, contents }, { html });
  });

  it("will support wikilinks whose path contains proper apostrophes", function (done) {
    const path = "/hello.txt";
    const html = '<p><a href="/target" class="wikilink">Hey</a></p>';

    const files = [
      { path: "/Target’s.md", content: "Link: target\n# Hey" },
      { path, content: "[[Target’s]]" },
    ];

    const entry = { path, html };

    this.syncAndCheck(files, entry, done);
  });

  it("will support wikilinks by title, ignoring case", function (done) {
    const path = "/hello.txt";

    const files = [
      { path: "/target.md", content: "Link: target\n# Title" },
      { path, content: "[[title]]" },
    ];

    const entry = {
      path,
      html: '<p><a href="/target" class="wikilink">Title</a></p>',
    };

    this.syncAndCheck(files, entry, done);
  });

  it("will resolve wikilinks by title to pages as well as posts", function (done) {
    const path = "/LinkingPost.md";

    const files = [
      {
        path: "/About.md",
        content: "Title: About Us\nLink: about\nPage: yes\n\n# About this site",
      },
      {
        path,
        content: "Title: Linking Post\nLink: linking-post\n\n[[About Us]]",
      },
    ];

    const entry = {
      path,
      html: '\n<p><a href="/about" class="wikilink">About Us</a></p>',
    };

    this.syncAndCheck(files, entry, done);
  });

  it("will read the titles once for every title link in a post", function (done) {
    const Entries = require("models/entries");
    const path = "/Links.md";

    const files = [
      { path: "/One.md", content: "Link: one\n# First post" },
      { path: "/Two.md", content: "Link: two\n# Second post" },
      { path: "/Three.md", content: "Link: three\nPage: yes\n# A page" },
    ];

    const entry = {
      path,
      html:
        '<p><a href="/one" class="wikilink">First post</a> ' +
        '<a href="/two" class="wikilink">Second post</a> ' +
        '<a href="/three" class="wikilink">A page</a> ' +
        '<a href="/one" class="wikilink">First post</a> ' +
        '<a href="Missing" class="wikilink">Missing</a></p>',
    };

    this.syncAndCheck(files, [], (err) => {
      if (err) return done.fail(err);

      // Once for the post list and once for the page list, not once per link
      const lists = spyOn(Entries, "getListIDs").and.callThrough();

      this.syncAndCheck(
        [
          {
            path,
            content:
              "[[First post]] [[second post]] [[A page]] [[First post]] [[Missing]]",
          },
        ],
        entry,
        (err) => {
          if (err) return done.fail(err);
          expect(lists.calls.allArgs().map((args) => args[1])).toEqual([
            "entries",
            "pages",
          ]);
          done();
        }
      );
    });
  });

  // Syncs 30 posts one after another, which takes longer than the default
  // 5 seconds on a busy runner. A spec that times out keeps running into the
  // next one, which then fails on this one's expectations.
  for (let n = 0; n < 30; n++)
    it(
      "will read the titles in batches " + n,
      async function () {
        const Entry = require("models/entry");
        const { titleIndex } = require("build/plugins/wikilinks/byTitle");

        // More posts than byTitle reads at once (25)
        const files = [];
        for (let i = 0; i < 30; i++) {
          files.push({
            path: `/Post ${i}.md`,
            content: `Link: post-${i}\n# Post number ${i}`,
          });
        }

        await new Promise((resolve, reject) =>
          this.syncAndCheck(files, [], (err) => (err ? reject(err) : resolve()))
        );

        const get = spyOn(Entry, "get").and.callThrough();
        const titles = await titleIndex(this.blog.id)();

        const batches = get.calls.allArgs().map((args) => args[1].length);
        expect(Math.max(...batches)).toBeLessThanOrEqual(25);
        expect(titles.length).toEqual(30);
        expect(titles).toContain({
          title: "Post number 7",
          url: "/post-7",
          path: "/Post 7.md",
        });
      },
      60 * 1000
    );

  describe("in an image's EXIF ImageDescription", function () {
    const image = require("path").join(
      __dirname,
      "../../converters/img/tests/descriptions/wikilink.jpg"
    );

    beforeEach(async function () {
      await this.blog.write({
        path: "/Target.txt",
        content: "Link: target\n\n# Target\n\nThe linked file.",
      });
      await require("storage/folder").writeFrom(
        this.blog.id,
        "/Photo.jpg",
        image
      );
      await this.blog.rebuild();
    });

    it("resolves wikilinks when the plugin is enabled", async function () {
      this.blog.plugins.wikilinks = { enabled: true, options: {} };

      const entry = await require("build")(this.blog, "/Photo.jpg");

      expect(entry.exif.ImageDescription).toEqual(
        'See <a href="/target" class="wikilink">Target</a> and <a href="/target" class="wikilink">the target</a>'
      );
      expect(entry.dependencies).toContain("/Target.txt");
    });

    it("leaves wikilinks unresolved when the plugin is disabled", async function () {
      this.blog.plugins.wikilinks = { enabled: false, options: {} };

      const entry = await require("build")(this.blog, "/Photo.jpg");

      expect(entry.exif.ImageDescription).toEqual(
        'See <a href="Target" title="wikilink">Target</a> and <a href="Target" title="wikilink">the target</a>'
      );
      expect(entry.dependencies).not.toContain("/Target.txt");
    });
  });

  it("will support media embedding", async function () {
    await this.blog.write({
      path: "/_Image.png",
      content: await global.test.fake.pngBuffer(),
    });

    await this.blog.write({
      path: "/Post.txt",
      content: "![[_Image|An example image]]",
    });

    await this.blog.rebuild();

    const entry = await this.blog.check({ path: "/Post.txt" });

    expect(entry.html).toContain("<img");
    expect(entry.html).toContain('src="');

    expect(entry.html).not.toContain('title="wikilink"');
    expect(entry.html).toContain('alt="An example image"');
  });

  it("will support media embedding with spaces in filenames", async function () {
    await this.blog.write({
      path: "/Pasted image 2024-01-01.png",
      content: await global.test.fake.pngBuffer(),
    });

    await this.blog.write({
      path: "/SpacesPost.txt",
      content: "![[Pasted image 2024-01-01.png]]",
    });

    await this.blog.rebuild();

    const entry = await this.blog.check({ path: "/SpacesPost.txt" });

    expect(entry.html).toContain("<img");
    expect(entry.html).toContain('src="');

    expect(entry.html).toContain("/_image_cache/");
    expect(entry.html).toContain('alt="Pasted image 2024-01-01.png"');
  });

  it("will support media embedding from nested folders", async function () {
    await this.blog.write({
      path: "/Assets/image.png",
      content: await global.test.fake.pngBuffer(),
    });

    await this.blog.write({
      path: "/NestedPost.txt",
      content: "![[Assets/image.png]]",
    });

    await this.blog.rebuild();

    const entry = await this.blog.check({ path: "/NestedPost.txt" });

    expect(entry.html).toContain("<img");
    expect(entry.html).toContain('src="');

    expect(entry.html).toContain('alt="Assets/image.png"');
    expect(entry.html).toContain("/_image_cache/");
  });

  it("will process embedded media through the image cache", async function () {
    await this.blog.write({
      path: "/Assets/photo.png",
      content: await global.test.fake.pngBuffer(),
    });

    await this.blog.write({
      path: "/CachedMediaPost.txt",
      content: "![[Assets/photo.png]]",
    });

    await this.blog.rebuild();

    const entry = await this.blog.check({ path: "/CachedMediaPost.txt" });

    expect(entry.html).toContain("<img");
    expect(entry.html).toContain("/_image_cache/");
  });

  it("will support video embedding with piped alt text", async function () {
    await this.blog.write({
      path: "/Assets/video.mp4",
      content: Buffer.from("fake video content"),
    });

    await this.blog.write({
      path: "/PipedAltPost.txt",
      content: "![[Assets/video.mp4|Demo video]]",
    });

    await this.blog.rebuild();

    const entry = await this.blog.check({ path: "/PipedAltPost.txt" });

    expect(entry.html).toContain('src="');
    expect(entry.html).toContain("video.mp4");
    expect(entry.html).not.toContain('title="wikilink"');
    expect(entry.html).toContain("Demo video");
  });

  it("will support audio embedding via wikilinks", async function () {
    await this.blog.write({
      path: "/Assets/audio.mp3",
      content: Buffer.from("fake audio content"),
    });

    await this.blog.write({
      path: "/AudioPost.txt",
      content: "![[Assets/audio.mp3|Sample audio]]",
    });

    await this.blog.rebuild();

    const entry = await this.blog.check({ path: "/AudioPost.txt" });

    expect(entry.html).toContain('src="');
    expect(entry.html).toContain("audio.mp3");
    expect(entry.html).not.toContain('title="wikilink"');
    expect(entry.html).toContain("Sample audio");
  });

  it("will support document embedding via wikilinks", async function () {
    await this.blog.write({
      path: "/Assets/document.pdf",
      content: Buffer.from("%PDF-1.4 fake pdf content"),
    });

    await this.blog.write({
      path: "/DocumentPost.txt",
      content: "![[Assets/document.pdf|Reference PDF]]",
    });

    await this.blog.rebuild();

    const entry = await this.blog.check({ path: "/DocumentPost.txt" });

    // The embed src resolves to an existing folder file, so
    // app/build/plugins/folderAssets bakes it into a %%BLOT_CDN%%-prefixed,
    // versioned URL at build time rather than leaving the raw path.
    expect(entry.html).toMatch(
      /<embed src="%%BLOT_CDN%%\/[^/"]+\/folder\/v-[a-f0-9]{8}\/Assets\/document\.pdf"/
    );
    expect(entry.html).not.toContain('title="wikilink"');
  });

  it("will support wikilinks by URL", function (done) {
    const path = "/hello.txt";

    const files = [
      { path: "/target.md", content: "Link: target\n# Title" },
      { path, content: "[[Target]]" },
    ];

    const entry = {
      path,
      html: '<p><a href="/target" class="wikilink">Title</a></p>',
    };

    this.syncAndCheck(files, entry, done);
  });

  it("will support wikilinks with a fuzzy match for the path", function (done) {
    const path = "/Subdirectory/Source.md";
    const tests = [
      "[[Target_file]]",
      "[[Target-file]]",
      "[[Target file]]",
      "[[tArget!file]]",
      "[[/Subdirectory/tArget!file]]",
      "[[/Subdirectory/Target_file]]",
      "[[/Subdirectory/Target file]]",
      "[[/Subdirectory/Target-file]]",
    ];
    const content = tests.join("\n");

    const linkPath = "/Subdirectory/Target_file.txt";
    const linkContent = "Link: target\n\n# Target\n\nThe linked file.";

    // We know that Blot has worked out which file to link to
    // because the href is set to target and the link text to Target!
    const html =
      "<p>" +
      Array.from(Array(tests.length))
        .map((i) => '<a href="/target" class="wikilink">Target</a>')
        .join(" ") +
      "</p>";

    const files = [
      { path: linkPath, content: linkContent },
      { path, content },
    ];

    const entry = { path, html };

    this.syncAndCheck(files, entry, done);
  });

  // Pandoc maps Target's to Target’s before the wikilinks plugin gets ahold
  // of the HTML which breaks the path, so wikilinks handles this.
  it("will support wikilinks whose path contains fake apostrophes", function (done) {
    const path = "/hello.txt";
    const html = '<p><a href="/target" class="wikilink">Hey</a></p>';

    const files = [
      { path: "/Target's.md", content: "Link: target\n# Hey" },
      { path, content: "[[Target's]]" },
    ];

    const entry = { path, html };

    this.syncAndCheck(files, entry, done);
  });

  it("will convert wikilinks whose path contains square brackets", async function () {
    const contents = "[[../[snips]/wikilink]]";
    const path = "/hello.txt";
    const html =
      '<p><a href="../[snips]/wikilink" class="wikilink">../[snips]/wikilink</a></p>';

    this.blog.plugins.wikilinks = { enabled: true, options: {} };
    await this.buildAndCheck({ path, contents }, { html });
  });

  it("preserves piped link text", function (done) {
    const path = "/hello.md";
    const content = "[[wikilink|Hey]]";

    const linkPath = "/wikilink.md";
    const linkContent = "Link: foo\n\nWikilink";

    // We know that Blot has worked out which file to link to
    // because the href is set to foo!
    const html = '<p><a href="/foo" class="wikilink">Hey</a></p>';

    const files = [
      { path: linkPath, content: linkContent },
      { path, content },
    ];

    const entry = { path, html };

    this.syncAndCheck(files, entry, done);
  });

  // the linked file is added after the linking file
  it("turns wikilinks into links in reverse order", function (done) {
    const path = "/hello.md";
    const content = "[[Wikilink]]";

    const linkPath = "/Wikilink.md";
    const linkContent = "Link: foo\n\nWikilink";

    // We know that Blot has worked out which file to link to
    // because the href is set to foo!
    const html = '<p><a href="/foo" class="wikilink">Wikilink</a></p>';

    const files = [
      { path, content },
      { path: linkPath, content: linkContent },
    ];

    const entry = { path, html };

    this.syncAndCheck(files, entry, done);
  });

  it("turns absolute wikilinks into links", function (done) {
    const path = "/Sub/Source.md";
    const tests = [
      // Absolute perfect path without extension
      "[[/Sub/child/Target]]",
      // Absolute perfect path with extension
      "[[/Sub/child/Target.txt]]",
      // Absolute path with bad case
      "[[/sUb/child/taRget]]",
      // Absolute path with bad case and extension
      "[[/sUb/child/taRget.txt]]",
      // Absolute path with extra slashes
      "[[//Sub/child//Target.txt/]]",
      // Absolute perfect path without extension and leading slash
      "[[Sub/child/Target]]",
      // Absolute perfect path with extension and without leading slash
      "[[Sub/child/Target.txt]]",
      // Absolute path with bad case and without leading slash
      "[[sUb/child/taRget]]",
      // Absolute path with bad case and extension and without leading slash
      "[[sUb/child/taRget.txt]]",
      // Absolute path with extra slashes and without leading slash
      "[[Sub//child//Target.txt/]]",
    ];

    const content = tests.join("\n");

    const linkPath = "/Sub/child/Target.txt";
    const linkContent = "Link: not-target\n\n# Not Target\n\nThe linked file.";

    // We know that Blot has worked out which file to link to
    // because the href is set to target and the link text to Target!
    const html =
      "<p>" +
      Array.from(Array(tests.length))
        .map((i) => '<a href="/not-target" class="wikilink">Not Target</a>')
        .join(" ") +
      "</p>";

    const files = [
      { path: linkPath, content: linkContent },
      { path, content },
    ];

    const entry = { path, html };

    this.syncAndCheck(files, entry, done);
  });

  it("supports relative wikilinks in subdirectory", function (done) {
    const path = "/Sub/Source.md";
    const tests = [
      // Relative perfect path
      "[[./child/Target]]",
      // Relative perfect path with extension
      "[[./child/Target.md]]",
      // Relative path with bad case
      "[[./Child/target]]",
      // Relative path with bad case and extension
      "[[./Child/target.md]]",
      // Relative path without dot-slash
      "[[child/Target]]",
      // Relative path without dot-slash and extension
      "[[child/Target.md]]",
      // Relative path without bad case and dot-slash
      "[[Child/target]]",
      // Relative path without bad case and dot-slash but extension
      "[[Child/target.md]]",
    ];
    const content = tests.join("\n");

    const linkPath = "/Sub/child/Target.md";
    const linkContent = "Link: target\n\n# Target\n\nThe linked file.";

    // We know that Blot has worked out which file to link to
    // because the href is set to target and the link text to Target!
    const html =
      "<p>" +
      Array.from(Array(tests.length))
        .map((i) => '<a href="/target" class="wikilink">Target</a>')
        .join(" ") +
      "</p>";

    const files = [
      { path: linkPath, content: linkContent },
      { path, content },
    ];

    const entry = { path, html };

    this.syncAndCheck(files, entry, done);
  });

  it("supports relative wikilinks in same directory", function (done) {
    const path = "/Sub/Source.md";
    const tests = [
      // Relative perfect path
      "[[./Target]]",
      // Relative perfect path with extension
      "[[./Target.md]]",
      // Relative path with bad case
      "[[./target]]",
      // Relative path with bad case and extension
      "[[./target.md]]",
      // Relative path without dot-slash
      "[[Target]]",
      // Relative path without dot-slash and extension
      "[[Target.md]]",
      // Relative path with bad case and without dot-slash
      "[[target]]",
      // Relative path without bad case and dot-slash but extension
      "[[target.md]]",
    ];
    const content = tests.join("\n");

    const linkPath = "/Sub/Target.md";
    const linkContent = "Link: target\n\n# Target\n\nThe linked file.";

    // We know that Blot has worked out which file to link to
    // because the href is set to target and the link text to Target!
    const html =
      "<p>" +
      Array.from(Array(tests.length))
        .map((i) => '<a href="/target" class="wikilink">Target</a>')
        .join(" ") +
      "</p>";

    const files = [
      { path: linkPath, content: linkContent },
      { path, content },
    ];

    const entry = { path, html };

    this.syncAndCheck(files, entry, done);
  });

  it("supports relative wikilinks in a parent directory", function (done) {
    const path = "/Sub/Deep/Source.md";
    const tests = [
      // Relative perfect path
      "[[../Target]]",
      // Relative perfect path with extension
      "[[../Target.md]]",
      // Relative path with bad case
      "[[../target]]",
      // Relative path with bad case and extension
      "[[../target.md]]",
      // Relative path without dot-slash
      "[[../../Sub/Target]]",
      // Relative path without dot-slash and extension
      "[[../../Sub/Target.md]]",
      // Relative path with bad case and without dot-slash
      "[[../../Sub/target]]",
      // Relative path without bad case and dot-slash but extension
      "[[../../Sub/target.md]]",
    ];
    const content = tests.join("\n");

    const linkPath = "/Sub/Target.md";
    const linkContent = "Link: target\n\n# Target\n\nThe linked file.";

    // We know that Blot has worked out which file to link to
    // because the href is set to target and the link text to Target!
    const html =
      "<p>" +
      Array.from(Array(tests.length))
        .map((i) => '<a href="/target" class="wikilink">Target</a>')
        .join(" ") +
      "</p>";

    const files = [
      { path: linkPath, content: linkContent },
      { path, content },
    ];

    const entry = { path, html };

    this.syncAndCheck(files, entry, done);
  });

  // we switch the order when writing files to test
  // the scenario in which the linked file is added
  // after the file that does the linking
  it("turns wikilinks into links using dependencies", function (done) {
    const path = "/contains-wikilink.md";
    const content = "[[target-of-link]]";

    const linkPath = "/target-of-link.md";
    const linkContent = "Link: foo\nTitle:Wikilink\nHello!";

    // We know that Blot has worked out which file to link to
    // because the href is set to foo!
    const html = '<p><a href="/foo" class="wikilink">Wikilink</a></p>';

    const files = [
      { path, content },
      { path: linkPath, content: linkContent },
    ];

    const entry = { path, html, dependencies: ["/target-of-link.md"] };

    this.syncAndCheck(files, entry, done);
  });

  // You can embed images by wikilink using only the filename
  it("turns wikilinks into links using dependencies", function (done) {
    const path = "/contains-wikilink.md";
    const content = "![[Image.jpg]]";

    const imagePath = "/_Images/Image.jpg";
    const imageContent = "BinaryImageContent";

    // The src resolves to an existing folder file, so
    // app/build/plugins/folderAssets bakes it into a %%BLOT_CDN%%-prefixed,
    // versioned URL at build time rather than leaving the raw path.
    const html = (actual) =>
      /^<p><img src="%%BLOT_CDN%%\/[^/"]+\/folder\/v-[a-f0-9]{8}\/_Images\/Image\.jpg" title="Image\.jpg" alt="Image\.jpg"><span class="caption">Image\.jpg<\/span><\/p>$/.test(
        actual
      );

    const files = [
      { path: imagePath, content: imageContent },
      { path, content },
    ];

    const entry = {
      path,
      html,
      dependencies: ["/Image.jpg", "/_Images/Image.jpg"],
    };

    this.syncAndCheck(files, entry, done);
  });

  // You can embed images by wikilink using only the filename
  it("turns wikilinks into embedded images using the filename and respects the caption", function (done) {
    const path = "/contains-image.md";
    const content = "![[pic.png|Caption text]]";

    const imagePath = "/Files/Pic.png";
    const imageContent = "BinaryImageContent";

    // The src resolves to an existing folder file, so
    // app/build/plugins/folderAssets bakes it into a %%BLOT_CDN%%-prefixed,
    // versioned URL at build time rather than leaving the raw path.
    const html = (actual) =>
      /^<p><img src="%%BLOT_CDN%%\/[^/"]+\/folder\/v-[a-f0-9]{8}\/Files\/Pic\.png" title="Caption text" alt="Caption text"><span class="caption">Caption text<\/span><\/p>$/.test(
        actual
      );

    const files = [
      { path: imagePath, content: imageContent },
      { path, content },
    ];

    const entry = { path, html, dependencies: ["/pic.png", "/Files/Pic.png"] };

    this.syncAndCheck(files, entry, done);
  });
});
