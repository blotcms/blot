describe("import plain text", function () {
  const plainText = require("../plain_text");

  it("escapes what Markdown or HTML would act on", function () {
    expect(plainText("Save *everything*")).toBe("Save \\*everything\\*");
    expect(plainText('a <b>x</b> & "q"')).toBe(
      "a \\&lt;b\\&gt;x\\&lt;/b\\&gt; &amp; &quot;q&quot;"
    );
    expect(plainText("back\\slash `code` [link]")).toBe(
      "back\\\\slash \\`code\\` \\[link\\]"
    );
  });

  it("keeps a line from becoming a heading or a list", function () {
    expect(plainText("# a heading\n- item\n+ two\n2. three\n10) four")).toBe(
      "\\# a heading\n\\- item\n\\+ two\n2\\. three\n10\\) four"
    );
    expect(plainText("#tag a - b 1. c 3.14")).toBe("#tag a - b 1. c 3.14");
  });

  it("leaves underscores inside words alone", function () {
    expect(plainText("@ada_lovelace _hi_ x_")).toBe(
      "@ada_lovelace \\_hi\\_ x\\_"
    );
  });

  it("escapes underscores only where they could make emphasis", function () {
    expect(plainText("x_ and @_ada and _y")).toBe("x_ and @_ada and _y");
    expect(plainText("hi @_ada and x_")).toBe("hi @\\_ada and x\\_");
    expect(plainText("a _ b _ c")).toBe("a _ b _ c");
    expect(plainText("one _two\n\nthree_")).toBe("one _two\n\nthree_");
    expect(plainText("_one_\n\ntwo_")).toBe("\\_one\\_\n\ntwo_");
    expect(plainText("say _this and that_ now")).toBe(
      "say \\_this and that\\_ now"
    );
    expect(plainText("😀 _hello_")).toBe("😀 \\_hello\\_");
  });
});
