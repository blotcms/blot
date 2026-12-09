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

  it("leaves underscores inside words alone", function () {
    expect(plainText("@ada_lovelace _hi_ x_")).toBe(
      "@ada_lovelace \\_hi\\_ x\\_"
    );
  });
});
