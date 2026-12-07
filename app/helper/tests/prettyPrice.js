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
    expect(prettyPrice(1000, "cad")).toBe("CA$10");
    expect(prettyPrice(1000, "nzd")).toBe("NZ$10");
    expect(prettyPrice(600, "chf")).toMatch(/^CHF\s6$/);
    // Yen has no minor unit: 1100 is ¥1,100
    expect(prettyPrice(1100, "jpy")).toBe("¥1,100");
    expect(prettyPrice(600, "usd")).toBe("$6");
  });

  it("writes each currency as its home country's shops do", function () {
    // Intl puts a no-break space between number and symbol
    const spaced = (price) => price.replace(/\s/g, " ");
    expect(spaced(prettyPrice(7000, "sek"))).toBe("70 kr");
    expect(spaced(prettyPrice(6950, "sek"))).toBe("69,50 kr");
    expect(spaced(prettyPrice(4500, "dkk"))).toBe("45 kr.");
    expect(spaced(prettyPrice(7000, "nok"))).toBe("70 kr");
    expect(spaced(prettyPrice(2500, "pln"))).toBe("25 zł");
    expect(spaced(prettyPrice(15000, "czk"))).toBe("150 Kč");
    expect(spaced(prettyPrice(1234500, "sek"))).toBe("12 345 kr");
    // India groups by lakhs: ₹1,00,000
    expect(prettyPrice(60000, "inr")).toBe("₹600");
    expect(prettyPrice(720000, "inr")).toBe("₹7,200");
    expect(prettyPrice(10000000, "inr")).toBe("₹1,00,000");
  });

  it("can always show the minor units", function () {
    expect(prettyPrice(600, "usd", { minorUnits: true })).toBe("$6.00");
    expect(prettyPrice(600, "eur", { minorUnits: true })).toBe("€6.00");
    expect(prettyPrice(1100, "jpy", { minorUnits: true })).toBe("¥1,100");
  });
});
