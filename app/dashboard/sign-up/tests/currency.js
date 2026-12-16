describe("sign-up currency", function () {
  const currency = require("../currency");
  const geoip = require("../../../helper/geoip");
  const prices = require("../../../../config/billing/prices");

  // A request from an address helper/geoip places in this country
  const from = (country, cookies) => {
    geoip.country.and.callFake((ip) => (ip === "203.0.113.1" ? country : null));
    return { ip: "203.0.113.1", cookies: cookies || {} };
  };

  // Each spec starts with only USD offered, and the price list's own flags
  // are put back afterwards
  let offered;

  beforeEach(function () {
    spyOn(geoip, "country").and.returnValue(null);
    offered = {};
    for (const [code, entry] of Object.entries(prices.CURRENCIES)) {
      offered[code] = entry.offered;
      if (code !== "usd") entry.offered = false;
    }
  });

  afterEach(function () {
    for (const [code, flag] of Object.entries(offered))
      prices.CURRENCIES[code].offered = flag;
  });

  describe("fromCountry", function () {
    it("knows each country's currency", function () {
      expect(currency.fromCountry("GB")).toBe("gbp");
      expect(currency.fromCountry("at")).toBe("eur");
      expect(currency.fromCountry("CH")).toBe("chf");
      expect(currency.fromCountry("JP")).toBe("jpy");
      expect(currency.fromCountry("SE")).toBe("sek");
      expect(currency.fromCountry("IN")).toBe("inr");
    });

    it("suggests nothing for other countries", function () {
      expect(currency.fromCountry("US")).toBeNull();
      expect(currency.fromCountry("BR")).toBeNull();
      expect(currency.fromCountry(null)).toBeNull();
    });
  });

  describe("suggest", function () {
    it("suggests USD while only USD is offered", function () {
      expect(currency.suggest(from("GB"))).toBe("usd");
    });

    it("suggests an offered currency from the visitor's country", function () {
      prices.CURRENCIES.gbp.offered = true;
      expect(currency.suggest(from("GB"))).toBe("gbp");
      expect(currency.suggest(from("DE"))).toBe("usd");
      expect(currency.suggest(from(null))).toBe("usd");
      expect(currency.suggest({})).toBe("usd");
    });
  });
});
