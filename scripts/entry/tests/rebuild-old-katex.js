describe("scripts/entry/rebuild-old-katex", function () {
  const { hasOldKatex } = require("../rebuild-old-katex");

  it("finds math rendered with the old class names", function () {
    expect(
      hasOldKatex(
        '<span class="katex"><span class="base"><span class="strut"></span></span></span>'
      )
    ).toBe(true);
  });

  it("leaves math rendered with the prefixed names", function () {
    expect(
      hasOldKatex(
        '<span class="katex"><span class="katex-base"><span class="katex-strut"></span></span></span>'
      )
    ).toBe(false);
  });

  it("leaves entries without math", function () {
    expect(hasOldKatex('<div class="base">Not math</div>')).toBe(false);
    expect(hasOldKatex(undefined)).toBe(false);
  });
});
