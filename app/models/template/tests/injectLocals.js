const config = require("../../../config");
const injectLocals = require("../injectLocals");

describe("injectLocals", function () {
  it("populates a font local's styles from just an id", function () {
    const locals = { font: { id: "geist" } };

    injectLocals(locals);

    expect(locals.font.name).toEqual("Geist");
    expect(locals.font.styles).toContain("@font-face");
    // Mustache-rendered with the real CDN origin, not the raw token
    expect(locals.font.styles).toContain(config.cdn.origin);
    expect(locals.font.styles).not.toContain("{{{config.cdn.origin}}}");
  });

  it("emits only .woff2 and .woff sources after the format migration", function () {
    const locals = { body_font: { id: "geist" } };

    injectLocals(locals);

    expect(locals.body_font.styles).toContain("format('woff2')");
    expect(locals.body_font.styles).toContain("format('woff')");
    expect(locals.body_font.styles).not.toMatch(/\.(eot|ttf|otf|svg)\b/);
    expect(locals.body_font.styles).not.toContain("embedded-opentype");
    expect(locals.body_font.styles).not.toContain("iefix");
  });

  it("overwrites protected props (styles/name/stack) from the registry", function () {
    const locals = {
      title_font: {
        id: "geist",
        name: "Stale Name",
        stack: "'Stale Stack'",
        styles: "@font-face{src:url('/fonts/geist/regular.ttf')}",
      },
    };

    injectLocals(locals);

    expect(locals.title_font.name).toEqual("Geist");
    expect(locals.title_font.stack).not.toEqual("'Stale Stack'");
    expect(locals.title_font.styles).not.toContain(".ttf");
  });

  it("keeps non-protected props already set on the local", function () {
    const locals = { font: { id: "geist", line_height: 9.9 } };

    injectLocals(locals);

    expect(locals.font.line_height).toEqual(9.9);
  });

  it("leaves an unknown font id untouched and does not throw", function () {
    const locals = { font: { id: "not-a-real-font" } };

    expect(function () {
      injectLocals(locals);
    }).not.toThrow();

    expect(locals.font).toEqual({ id: "not-a-real-font" });
  });

  it("ignores locals that are not font or *_font keys", function () {
    const locals = { page_size: 20, heading: { id: "geist" } };

    injectLocals(locals);

    expect(locals.heading).toEqual({ id: "geist" });
    expect(locals.page_size).toEqual(20);
  });

  it("keeps the hanging punctuation rules only on the body font", function () {
    const locals = {
      font: { id: "computer-modern" },
      syntax_highlighter_font: { id: "computer-modern-typewriter" },
      title_font: { id: "geist" },
    };

    injectLocals(locals);

    expect(locals.font.styles).toContain(".pull-double");
    expect(locals.font.styles).toContain(".push-single");
    expect(locals.syntax_highlighter_font.styles).toContain("@font-face");
    for (const key of ["syntax_highlighter_font", "title_font"]) {
      expect(locals[key].styles).not.toMatch(/\.(pull|push)-(double|single)/);
    }
  });

  it("sizes the double quote hang to the curly quote, not the straight one", function () {
    const locals = { font: { id: "computer-modern" } };

    injectLocals(locals);

    // Computer Modern: the curly double quote is 0.3325em wide, the straight " 0.5em
    expect(locals.font.styles).toMatch(/\.pull-double\s*\{margin-left:-\.3325/);
  });

  it("keeps the hanging punctuation rules on the Blog template's text_font", function () {
    const locals = {
      text_font: { id: "computer-modern" },
      title_font: { id: "computer-modern" },
    };

    injectLocals(locals);

    expect(locals.text_font.styles).toContain(".pull-double");
    expect(locals.title_font.styles).not.toContain(".pull-double");
    expect(locals.title_font.styles).not.toContain("@media");
  });

  it("keeps the small caps rule only on the body font", function () {
    const font = {
      id: "small-caps-spec-font",
      styles:
        "@font-face {font-family: X}\n.small-caps {font-family: Xsmall-caps;text-transform:lowercase}\n.pull-double {margin-left:-0.3em}",
    };

    for (const key of ["font", "text_font"]) {
      expect(injectLocals.fontStylesFor(key, font)).toContain(".small-caps");
    }

    for (const key of ["title_font", "syntax_highlighter_font"]) {
      const styles = injectLocals.fontStylesFor(key, font);
      expect(styles).toContain("@font-face");
      expect(styles).not.toContain(".small-caps");
      expect(styles).not.toContain(".pull-double");
    }
  });
});
