describe("formatMoney", function () {
  const formatMoney = require("helper/formatMoney");

  it("formats Stripe's smallest units like prettyPrice for dollars", function () {
    expect(formatMoney.fromMinor(2134, "usd")).toEqual("$21.34");
    expect(formatMoney.fromMinor(2000, "usd")).toEqual("$20");
    expect(formatMoney.fromMinor(210, "usd")).toEqual("$2.10");
    expect(formatMoney.fromMinor(3, "usd")).toEqual("$0.03");
    expect(formatMoney.fromMinor(720000, "usd")).toEqual("$7,200");
  });

  it("names other currencies", function () {
    expect(formatMoney.fromMinor(500, "gbp")).toEqual("£5");
    expect(formatMoney.fromMinor(650, "eur")).toEqual("€6.50");
    expect(formatMoney.fromMinor(900, "cad")).toEqual("CA$9");
    expect(formatMoney.fromMinor(1000, "aud")).toEqual("A$10");
  });

  it("counts zero-decimal currencies in whole units", function () {
    expect(formatMoney.fromMinor(1100, "jpy")).toEqual("¥1,100");
  });

  it("keeps the minor digits when fixed", function () {
    const fixed = { fixed: true };
    expect(formatMoney.fromMinor(600, "usd", fixed)).toEqual("$6.00");
    expect(formatMoney.fromMinor(450, "usd", fixed)).toEqual("$4.50");
    expect(formatMoney.fromMinor(1100, "jpy", fixed)).toEqual("¥1,100");
    expect(formatMoney(6, "GBP", fixed)).toEqual("£6.00");
  });

  it("formats PayPal's decimal amounts", function () {
    expect(formatMoney(Number("9.99"), "USD")).toEqual("$9.99");
    expect(formatMoney(Number("6.00"), "USD")).toEqual("$6");
  });

  it("falls back to the code for a currency Intl doesn't know", function () {
    expect(formatMoney(6, "XYZ")).toMatch(/6.*XYZ|XYZ.*6/);
  });

  it("throws on bad input", function () {
    expect(() => formatMoney("6", "usd")).toThrow();
    expect(() => formatMoney.fromMinor(600)).toThrow();
  });
});
