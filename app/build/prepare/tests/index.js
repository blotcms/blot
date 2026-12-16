describe("prepare", function () {
  const prepare = require("../index");

  beforeEach(function () {
    this.entry = {
      path: "",
      size: 123,
      html: "",
      updated: 123,
      draft: true,
      metadata: {},
    };
  });

  it("makes 'and' of an ampersand in a title, escaped or not", function () {
    const slugOf = (html) => {
      const entry = Object.assign({}, this.entry, { html });
      prepare(entry);
      return entry.slug;
    };

    expect(slugOf("<h1>Salt & Pepper</h1>")).toEqual("salt-and-pepper");
    expect(slugOf("<h1>Salt &amp; Pepper</h1>")).toEqual("salt-and-pepper");
    expect(slugOf("<h1>& Pepper</h1>")).toEqual("and-pepper");
    expect(slugOf("<h1>Salt &</h1>")).toEqual("salt-and");
    expect(slugOf("<h1>Salt, & Pepper!</h1>")).toEqual("salt-and-pepper");
    expect(slugOf("<h1>Salt&Pepper</h1>")).toEqual("saltandpepper");
  });

  // Front matter reads "title: 537" as a number
  it("takes a title that is a number as its text, for the slug too", function () {
    const entry = this.entry;

    entry.html = "<p>Hey there.</p>";
    entry.metadata = { title: 537 };

    prepare(entry);

    expect(entry.title).toEqual("537");
    expect(entry.slug).toEqual("537");
  });

  it("takes other numbers in front matter as text, whatever the key's case", function () {
    const entry = this.entry;

    entry.html = "<p>Hey there.</p>";
    entry.metadata = { Title: 12, slug: 537, summary: 42 };

    prepare(entry);

    expect(entry.title).toEqual("12");
    expect(entry.slug).toEqual("537");
    expect(entry.summary).toEqual("42");
  });

  it("makes the slug from the document when the title is not text", function () {
    const entry = this.entry;

    entry.html = "<h1>Hello world</h1><p>Hey there.</p>";
    entry.metadata = { title: true };

    prepare(entry);

    expect(entry.title).toEqual("Hello world");
    expect(entry.slug).toEqual("hello-world");
  });

  // This was the result of a rather niche bug, caused by files like this:
  // Title:
  // Hello world!
  // Blot was generating an empty title *and* an empty empty summary, since
  // 'Hello world!' was in the auto-generated title but not the metadata
  // title. The summary generated is now passed the metadata title too...
  it("includes what would become the title, in the summary, if the title is set to empty in the file's metadata", function () {
    const entry = this.entry;

    entry.html = "<p>Hey there.</p>";
    entry.metadata = {
      title: "",
    };

    prepare(entry);

    expect(entry.title).toEqual("");
    expect(entry.summary).toEqual("Hey there");
  });

  it("will not remove non-h1 title tags from the body", function () {
    const entry = this.entry;

    entry.html = "<p>Bar bat.</p><h3>How</h3><p>Now</p>";
    entry.metadata = {
      title: "Foo",
    };

    prepare(entry);

    expect(entry.title).toEqual("Foo");
    expect(entry.body).toEqual(entry.html);
    expect(entry.body).toEqual("<p>Bar bat.</p><h3>How</h3><p>Now</p>");
  });

  it("will generate a title from an ampersand", function () {
    const entry = this.entry;

    entry.html = "<p>&amp;</p>";

    prepare(entry);

    expect(entry.title).toEqual("&");
    expect(entry.body).toEqual(entry.html);
  });

  it("uses mixed-case metadata keys for page, menu and permalink", function () {
    const entry = this.entry;

    entry.path = "/post.txt";
    entry.html = "<p>Hello there</p>";
    entry.draft = false;
    entry.metadata = {
      Page: "yes",
      MENU: "no",
      Permalink: "/mixed-case",
    };

    prepare(entry);

    expect(entry.page).toEqual(true);
    expect(entry.menu).toEqual(false);
    expect(entry.permalink).toEqual("/mixed-case");
  });

  it("overwrites titleTag from canonical metadata key", function () {
    const entry = this.entry;

    entry.html = "<h1>Generated title</h1><p>Body</p>";
    entry.metadata = {
      titleTag: "Metadata title tag",
    };

    prepare(entry);

    expect(entry.titleTag).toEqual("Metadata title tag");
  });

  it("overwrites titleTag from mixed-case metadata key", function () {
    const entry = this.entry;

    entry.html = "<h1>Generated title</h1><p>Body</p>";
    entry.metadata = {
      TitleTag: "Mixed case metadata title tag",
    };

    prepare(entry);

    expect(entry.titleTag).toEqual("Mixed case metadata title tag");
  });

  it("overwrites teaserBody from metadata", function () {
    const entry = this.entry;

    entry.html = "<p>Generated teaser body</p>";
    entry.metadata = {
      teaserBody: "Metadata teaser body",
    };

    prepare(entry);

    expect(entry.teaserBody).toEqual("Metadata teaser body");
  });

  it("lists the markup fields front matter overwrites, ignoring text fields and case", function () {
    expect(
      prepare
        .overriddenMarkupFields({
          Teaser: "<p>Teaser</p>",
          TitleTag: "<h1>Title</h1>",
          teaserBody: "<p>Body</p>",
          body: "<p>Whole</p>",
          summary: "Summary",
          title: "Title",
          other: "<p>Unrelated</p>",
        })
        .sort()
    ).toEqual(["body", "teaser", "teaserBody", "titleTag"]);

    expect(prepare.overriddenMarkupFields({ summary: "Only text" })).toEqual(
      []
    );
    // overrides must be strings, like the model's fields
    expect(prepare.overriddenMarkupFields({ teaser: 5 })).toEqual([]);
  });

  it("generates an empty title when given an empty file", function () {
    const entry = this.entry;

    entry.html = "";

    prepare(entry);

    expect(entry.title).toEqual("");
  });
});
