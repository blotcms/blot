describe("demo overrides", function () {
  const demoOverrides = require("../middleware/demo-overrides");
  const FONTS = require("../static/fonts");
  const { stackWithFallback } = require("../static/fonts/fallback");
  const { fontStylesFor } = require("../../models/template/injectLocals");

  const COOKIE = demoOverrides.COOKIE;

  // Two fonts from Blot's list, other than the one the locals start with
  const [first, second] = FONTS.filter((font) => font.id !== "system-sans");

  const locals = () => ({
    background_color: "#ffffff",
    text_color: "#000000",
    link_color: "#0000ff",
    page_size: 10,
    font: {
      id: "system-sans",
      name: "System sans-serif",
      stack: "-apple-system, sans-serif",
      styles: "",
      font_size: 18,
      line_height: 1.5,
    },
    title_font: { id: "system-sans", font_size: 30, line_height: 1.2 },
    syntax_highlighter_font: { id: "system-mono", font_size: 14 },
  });

  function request({
    query = {},
    cookie,
    handle = "david",
    preview = true,
  } = {}) {
    return {
      preview,
      query,
      headers: cookie === undefined ? {} : { cookie },
      blog: { handle, template: "SITE:blog" },
    };
  }

  function response() {
    return {
      cookie: jasmine.createSpy("cookie"),
      clearCookie: jasmine.createSpy("clearCookie"),
    };
  }

  function run(options, input = locals()) {
    const req = request(options);
    const res = response();
    const output = demoOverrides(req, res, input);
    return { req, res, output, input };
  }

  it("applies a colour as hex", function () {
    const { req, output, input } = run({
      query: { text_color: "RED", link_color: "rgba(0, 0, 255, 0.5)" },
    });

    expect(output.text_color).toBe("#ff0000");
    expect(output.link_color).toBe("#0000ff80");
    expect(output.background_color).toBe("#ffffff");
    expect(req.previewOverrides).toBe(true);
    // The template's own locals are left alone
    expect(input.text_color).toBe("#000000");
  });

  it("applies code colours from Blot's themes, ignoring unknown ones", function () {
    const withHighlighter = () => ({
      ...locals(),
      syntax_highlighter: { id: "solarized-light" },
    });

    const { output } = run(
      { query: { syntax_highlighter: "night-owl" } },
      withHighlighter()
    );
    expect(output.syntax_highlighter.id).toBe("night-owl");
    expect(output.syntax_highlighter.styles).toContain("#011627");

    const unknown = run(
      { query: { syntax_highlighter: "not-a-theme" } },
      withHighlighter()
    );
    expect(unknown.output.syntax_highlighter.id).toBe("solarized-light");

    // Not on a template without code colours of its own
    const without = run({ query: { syntax_highlighter: "night-owl" } });
    expect(without.output.syntax_highlighter).toBeUndefined();
  });

  it("applies a font from Blot's list, keeping its size", function () {
    const { output, input } = run({
      query: { font: first.id, title_font: second.id },
    });

    expect(output.font).toEqual({
      ...input.font,
      id: first.id,
      name: first.name,
      stack: stackWithFallback(first),
      styles: fontStylesFor("font", first),
    });
    expect(output.font.font_size).toBe(18);
    expect(output.font.line_height).toBe(1.5);

    expect(output.title_font.id).toBe(second.id);
    expect(output.title_font.styles).toBe(fontStylesFor("title_font", second));
    expect(output.title_font.font_size).toBe(30);
    expect(input.font.id).toBe("system-sans");
  });

  it("ignores keys the template doesn't have, and keys that aren't colours or fonts", function () {
    const { req, output, input } = run({
      query: { accent_color: "#ff0000", page_size: "100", body_font: first.id },
    });

    expect(output).toBe(input);
    expect(output.accent_color).toBeUndefined();
    expect(output.page_size).toBe(10);
    expect(req.previewOverrides).toBeUndefined();
  });

  it("ignores a value that isn't a string", function () {
    const { output, input } = run({
      query: {
        text_color: ["#ff0000", "#00ff00"],
        font: { id: first.id, stack: "x}body{color:red", styles: "x" },
      },
    });

    expect(output).toBe(input);
  });

  it("ignores a colour that doesn't parse", function () {
    for (const value of [
      "red;}body{x:y",
      "#ff0000;}body{x:y",
      "url(https://example.com)",
      "",
      "#" + "f".repeat(100),
      "expression(alert(1))",
    ]) {
      const { output, input } = run({ query: { text_color: value } });
      expect(output).toBe(input);
    }
  });

  it("ignores a font that isn't in Blot's list", function () {
    for (const value of ["not-a-font", "'Comic Sans'", "abel;}", ""]) {
      const { output, input } = run({ query: { font: value } });
      expect(output).toBe(input);
    }
  });

  it("never changes the code font", function () {
    const { output, input } = run({
      query: { syntax_highlighter_font: first.id },
    });

    expect(output).toBe(input);
    expect(output.syntax_highlighter_font.id).toBe("system-mono");
  });

  it("only applies on a preview of one of Blot's templates on a demo blog", function () {
    const query = { text_color: "#ff0000" };

    for (const options of [
      { query, handle: "someone" },
      { query, preview: false },
    ]) {
      const { req, res, output, input } = run(options);
      expect(output).toBe(input);
      expect(res.cookie).not.toHaveBeenCalled();
      expect(req.previewOverrides).toBeUndefined();
    }

    // A template of the blog's own
    const req = request({ query });
    req.blog.template = "blog_123:blog";
    const res = response();
    const input = locals();
    expect(demoOverrides(req, res, input)).toBe(input);
  });

  it("keeps the choices in a cookie for the next request", function () {
    const { res } = run({
      query: { text_color: "#F00", font: first.id, accent_color: "#000" },
    });

    expect(res.cookie).toHaveBeenCalledTimes(1);
    const [name, value, options] = res.cookie.calls.mostRecent().args;
    expect(name).toBe(COOKIE);
    expect(options).toEqual(
      jasmine.objectContaining({
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: "/",
      })
    );
    // Only the accepted values, in the form Blot stores them
    expect(Object.fromEntries(new URLSearchParams(value))).toEqual({
      text_color: "#ff0000",
      font: first.id,
    });

    // Express's res.cookie encodes the value
    const cookie = "other=1; " + COOKIE + "=" + encodeURIComponent(value);
    const next = run({ cookie, query: { page: "2" } });
    expect(next.output.text_color).toBe("#ff0000");
    expect(next.output.font.id).toBe(first.id);
    expect(next.req.previewOverrides).toBe(true);
    expect(next.res.cookie).not.toHaveBeenCalled();
  });

  it("checks the cookie's choices again", function () {
    const value = new URLSearchParams({
      text_color: "red;}body{x:y",
      font: "nope",
      syntax_highlighter_font: first.id,
      link_color: "#00ff00",
    }).toString();
    const { output } = run({
      cookie: COOKIE + "=" + encodeURIComponent(value),
    });

    expect(output.text_color).toBe("#000000");
    expect(output.font.id).toBe("system-sans");
    expect(output.syntax_highlighter_font.id).toBe("system-mono");
    expect(output.link_color).toBe("#00ff00");
  });

  it("ignores a cookie it can't read", function () {
    const { output, input } = run({ cookie: COOKIE + "=%E0%A4%A" });
    expect(output).toBe(input);
  });

  it("lets the query replace the cookie", function () {
    const cookie =
      COOKIE +
      "=" +
      encodeURIComponent(new URLSearchParams({ link_color: "#00ff00" }));
    const { output, res } = run({
      cookie,
      query: { text_color: "#ff0000" },
    });

    expect(output.text_color).toBe("#ff0000");
    expect(output.link_color).toBe("#0000ff");
    expect(res.cookie).toHaveBeenCalled();
  });

  it("clears the cookie when the query's choices are all invalid", function () {
    const { output, input, res } = run({ query: { text_color: "nope" } });
    expect(output).toBe(input);
    expect(res.cookie).not.toHaveBeenCalled();
    expect(res.clearCookie).toHaveBeenCalledWith(
      COOKIE,
      jasmine.objectContaining({ path: "/" })
    );
  });

  it("clears the cookie on reset", function () {
    const cookie =
      COOKIE +
      "=" +
      encodeURIComponent(new URLSearchParams({ text_color: "#ff0000" }));
    const { output, input, res, req } = run({
      cookie,
      query: { reset: "", text_color: "#ff0000" },
    });

    expect(output).toBe(input);
    expect(res.clearCookie).toHaveBeenCalled();
    expect(req.previewOverrides).toBeUndefined();
  });
});
