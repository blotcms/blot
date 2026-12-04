describe("prettyPrice", function () {
  const prettyPrice = require("helper/prettyPrice");
  const is = require("./util/is")(prettyPrice);

  it("works", function () {
    is(2134, "$21.34");
    is(2000, "$20");
    is(200, "$2");
    is(210, "$2.10");
    is(3, "$0.03");
    is(30, "$0.30");
  });

  it("formats other currencies in their minor units", function () {
    expect(prettyPrice(600, "eur")).toBe("€6");
    expect(prettyPrice(650, "EUR")).toBe("€6.50");
    expect(prettyPrice(500, "gbp")).toBe("£5");
    expect(prettyPrice(1000, "aud")).toBe("A$10");
    expect(prettyPrice(600, "chf")).toMatch(/^CHF\s6$/);
    expect(prettyPrice(7000, "sek")).toMatch(/^SEK\s70$/);
    // Yen has no minor unit: 1100 is ¥1,100
    expect(prettyPrice(1100, "jpy")).toBe("¥1,100");
    expect(prettyPrice(600, "usd")).toBe("$6");
  });

  it("can always show the minor units", function () {
    expect(prettyPrice(600, "usd", { minorUnits: true })).toBe("$6.00");
    expect(prettyPrice(600, "eur", { minorUnits: true })).toBe("€6.00");
    expect(prettyPrice(1100, "jpy", { minorUnits: true })).toBe("¥1,100");
  });
});
