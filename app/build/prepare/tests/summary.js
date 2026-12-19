describe("summary", function () {
  const cheerio = require("cheerio");
  const summary = require("../summary");
  const Title = require("../title");

  beforeEach(function () {
    this.summary = function (input) {
      const $ = cheerio.load(
        input.html,
        {
          decodeEntities: false,
          withDomLvl1: false, // this may cause issues?
        },
        false
      );

      // As in prepare/index.js: the title is taken out first
      if (input.extractTitle) {
        const parsed = Title($, "/post.txt");
        return summary($, parsed.title, { subtitle: parsed.subtitle });
      }

      return summary($, input.title || "");
    };
  });

  it("is empty when HTML is empty", function () {
    expect(
      this.summary({
        title: "",
        html: "",
      })
    ).toEqual("");
  });

  it("is the text of the first paragraph", function () {
    expect(
      this.summary({
        html: "<p>H</p>",
      })
    ).toEqual("H");
  });

  it("contains text inside inline elements", function () {
    expect(
      this.summary({
        html: "<p>H<b>ell</b>o</p>",
      })
    ).toEqual("Hello");
  });

  it("handles html entities in the title", function () {
    expect(
      this.summary({
        html: "<p>Ad&nbsp;Fontes</p><p>Lucili</p>",
        title: "Ad Fontes",
      })
    ).toEqual("Lucili");
  });

  it("does not contain the text of the title", function () {
    expect(
      this.summary({
        html: "<p>Hello</p><p>World</p>",
        title: "Hello",
      })
    ).toEqual("World");
  });

  // Not sure if I like this behaviour
  it("has spaces between separate paragraphs", function () {
    expect(
      this.summary({
        html: "<p>Hello</p><p>World</p>",
        title: "Hello",
      })
    ).toEqual("World");
  });

  it("will not contain or truncate long words", function () {
    expect(
      this.summary({
        html: "<p>Hello there helloooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooo.</p>",
      })
    ).toEqual("Hello there");
  });

  it("decodes HTML entities", function () {
    expect(
      this.summary({
        html: "<p>Hello & &amp; foo</p><p>there</p>",
      })
    ).toEqual("Hello & & foo there");
  });

  describe("subtitles", function () {
    it("uses an h2 directly after the h1, then the paragraph", function () {
      expect(
        this.summary({
          title: "Title",
          html: "<h1>Title</h1><h2>A subtitle</h2><p>First paragraph.</p>",
        })
      ).toEqual("A subtitle. First paragraph");
    });

    it("uses the h2 after the title's h1 once title.js removes it", function () {
      expect(
        this.summary({
          extractTitle: true,
          html: "<h1>Title</h1><h2>A subtitle</h2><p>First paragraph.</p>",
        })
      ).toEqual("A subtitle. First paragraph");
    });

    it("finds the subtitle when the title is not the first element", function () {
      expect(
        this.summary({
          extractTitle: true,
          html: "<p>Intro.</p><h1>Title</h1><h2>A subtitle</h2><p>Body.</p>",
        })
      ).toEqual("Intro. A subtitle. Body");
    });

    it("ignores an h2 before the title's h1", function () {
      expect(
        this.summary({
          extractTitle: true,
          html: "<h2>Section</h2><h1>Title</h1><p>Body.</p>",
        })
      ).toEqual("Body");
    });

    it("leaves math out of the subtitle", function () {
      expect(
        this.summary({
          title: "Title",
          html: '<h1>Title</h1><h2>On <span class="katex"><span class="katex-mathml">x^2</span>x2</span> squares</h2><p>Body.</p>',
        })
      ).toEqual("On squares. Body");
    });

    it("adds no full stop after a closing bracket or quote", function () {
      expect(
        this.summary({
          title: "Title",
          html: "<h1>Title</h1><h2>A subtitle (draft)</h2><p>Body.</p>",
        })
      ).toEqual("A subtitle (draft) Body");
    });

    it("keeps the subtitle's own punctuation", function () {
      expect(
        this.summary({
          title: "Title",
          html: "<h1>Title</h1><h2>Why?</h2><p>Because.</p>",
        })
      ).toEqual("Why? Because");
    });

    it("never uses an h2 that is not directly after the h1", function () {
      expect(
        this.summary({
          title: "Title",
          html: "<h1>Title</h1><p>Intro.</p><h2>Later</h2><p>More.</p>",
        })
      ).toEqual("Intro. More");
    });

    it("ignores a first h2 when the title did not come from an h1", function () {
      expect(
        this.summary({
          title: "Title",
          html: "<h2>Introduction</h2><p>First paragraph.</p>",
        })
      ).toEqual("First paragraph");
    });

    it("is unchanged without headings", function () {
      expect(
        this.summary({ title: "Title", html: "<p>First paragraph.</p>" })
      ).toEqual("First paragraph");
    });
  });
});
