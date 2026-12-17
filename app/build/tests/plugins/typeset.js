const build = require("../..");
const folder = require("../../../storage/folder");

describe("typeset plugin", function () {
  require("./util/setup")();

  it("leaves a bare link's dashes alone, and still typesets prose", async function () {
    const path = "/typeset-bare-link.txt";
    const url = "https://www.youtube.com/watch?v=-2--8j4JRcI";

    this.blog.plugins.typeset = {
      enabled: true,
      options: { punctuation: true, smallCaps: true },
    };

    await folder.write(this.blog.id, path, `a -- b\n\n${url}\n`);

    const entry = await build(this.blog, path);

    // the link's text still matches its href, so the video plugin embeds it
    // with the right ID instead of skipping it
    expect(entry.html).toContain("embed/-2--8j4JRcI");
    expect(entry.html).not.toContain("–8j4JRcI");
    // prose still gets its dash
    expect(entry.html).not.toContain("a -- b");
  });

  it("treats string false values as disabled for punctuation and small caps", async function () {
    const path = "/typeset-disabled.txt";
    const contents = 'He said "Hello" -- and NASA.';

    this.blog.plugins.typeset = {
      enabled: true,
      options: {
        punctuation: "off",
        smallCaps: "false",
      },
    };

    await folder.write(this.blog.id, path, contents);

    const entry = await build(this.blog, path);

    expect(entry.html).not.toContain('<span class="small-caps">');
    expect(entry.html).not.toContain("—");
    expect(entry.html).not.toContain("&mdash;");
    expect(entry.html).not.toContain("&thinsp;");
    expect(entry.html).not.toContain(" ");
  });

  it("treats string true values as enabled for punctuation and small caps", async function () {
    const path = "/typeset-enabled.txt";
    const contents = 'He said "Hello" -- and NASA.';

    this.blog.plugins.typeset = {
      enabled: "true",
      options: {
        punctuation: "on",
        smallCaps: "1",
      },
    };

    await folder.write(this.blog.id, path, contents);

    const entry = await build(this.blog, path);

    expect(entry.html).toContain('<span class="small-caps">NASA</span>');
    expect(entry.html).toContain("“");
    expect(/&mdash;|—/.test(entry.html)).toEqual(true);
  });

  describe("hanging punctuation", function () {
    const plugin = require("../../plugins/typeset");

    function run(html, punctuation) {
      return plugin.prerender(html, {
        punctuation,
        smallCaps: false,
        hangingPunctuation: true,
      });
    }

    it("hangs curly quotes", async function () {
      expect(await run("<p>He said “hello”.</p>", false)).toContain(
        '<span class="pull-double">“</span>'
      );
    });

    it("leaves straight quotes alone when punctuation is off", async function () {
      const html = await run("<p>He said \"hello\" and 'bye'.</p>", false);

      expect(html).not.toContain("pull-");
    });

    it("hangs the curly quotes punctuation makes", async function () {
      expect(await run('<p>He said "hello".</p>', true)).toContain(
        '<span class="pull-double">“</span>'
      );
    });
  });

  describe("quotes", function () {
    const plugin = require("../../plugins/typeset");

    function run(html) {
      return plugin.prerender(html, {
        punctuation: true,
        smallCaps: false,
        hangingPunctuation: false,
      });
    }

    it("uses the whole paragraph as context across inline tags", async function () {
      expect(
        await run(
          '<p>He said "see <a href="x">this</a> and <em>that</em>" today.</p>'
        )
      ).toEqual(
        '<p>He said “see <a href="x">this</a> and <em>that</em>” today.</p>'
      );
    });

    it("handles apostrophes, years and primes next to inline tags", async function () {
      expect(
        await run("<p>It's the <a href=\"x\">'93</a> class, 5'10\" tall.</p>")
      ).toEqual('<p>It’s the <a href="x">’93</a> class, 5′10″ tall.</p>');
    });

    // A paragraph with no blank lines becomes one huge <p>. Quote
    // substitution used to be quadratic in its size and blocked the event
    // loop for ~9s at 42KB, long enough to lapse the sync folder lock.
    it("typesets one very large paragraph with many inline tags quickly", async function () {
      let inner = "";

      while (inner.length < 40 * 1024)
        inner +=
          'He said "see <a href="http://example.com/' +
          inner.length +
          "\">this link</a> and <em>that</em>\" it's the '93 <span>thing</span> <br>";

      const start = Date.now();
      const result = await run("<p>" + inner + "</p>");
      const elapsed = Date.now() - start;

      expect(result).toContain("He said “see <a");
      expect(result).toContain("</em>” it’s the ’93 ");
      expect(elapsed).toBeLessThan(1000);
    });
  });

  // The plugin runs typeset's modules through its own walk (./walk), which
  // parses the document once rather than once per module.
  describe("walk", function () {
    const typeset = require("typeset");
    const walk = require("../../plugins/typeset/walk");

    const DOCUMENTS = [
      "<p>He said \"Hello\" -- and NASA's 'big' rocket... It's '93, 5'10\" tall.</p>",
      '<p>"<em>quoted</em>" and \'single <a href="x">link</a>\' -- “already” — USA, UK. (FBI)</p><p>A</p>',
      'text outside <p>"inside"</p> more "outside"',
      '<!-- "comment" --><pre>"code" -- NASA</pre><code>\'x\'</code><p>&quot;ent&quot; &#39;s &amp; R&amp;D &lt;tag&gt;</p>',
      '<p><span class="math">"$x$"</span> "a" <span class="small-caps">NASA</span> CIA</p>',
      '<h1>"Title" -- NASA</h1><ul><li>\'one\'</li><li>"two" ... </li></ul><blockquote>"Cat" said Ox.</blockquote>',
      '<p>“Curly” ‘quotes’ Wow. Oh "yes" Yo, Total. VW, AVIS</p><script>var a="b"; // --</script>',
      '<table><tr><td>"cell" -- NB</td></tr></table><div class="pull-x">"no"</div>',
      "",
      "<p></p><p> </p><p>\"</p><p>'</p>",
    ];

    // Every combination of the plugin's options, as prerender passes them
    const COMBINATIONS = [];
    [true, false].forEach((punctuation) =>
      [true, false].forEach((smallCaps) =>
        [true, false].forEach((hangingPunctuation) => {
          // Straight quotes don't hang here, unlike in typeset: that case is
          // covered by "hanging punctuation" below
          if (!punctuation && hangingPunctuation) return;
          const disable = ["ligatures", "hyphenate"];
          if (!punctuation) disable.push("spaces", "quotes", "punctuation");
          if (!smallCaps) disable.push("smallCaps");
          if (!hangingPunctuation) disable.push("hangingPunctuation");
          COMBINATIONS.push({ disable, ignore: ["span.math"] });
        })
      )
    );

    it("gives the same HTML as typeset", function () {
      DOCUMENTS.forEach((html) =>
        COMBINATIONS.forEach((options) =>
          expect(walk(html, options)).toEqual(typeset(html, options))
        )
      );
    });

    // typeset 0.3 (cheerio 0.22) serialized a single-quoted attribute holding
    // a double quote without escaping it, and mangled it a little more on
    // each re-parse between modules. cheerio 1.x escapes it.
    it("keeps an attribute holding a double quote intact", function () {
      const html = '<p>"x"</p><img alt=\'"x"\' src="a.jpg">';
      const options = { disable: ["ligatures", "hyphenate"] };

      expect(typeset(html, options)).toContain(
        '<img alt="&quot;x&quot;" src="a.jpg">'
      );
      expect(walk(html, options)).toEqual(typeset(html, options));
    });
  });
});
