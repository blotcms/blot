describe("sign-up currency", function () {
  const currency = require("../currency");
  const geoip = require("helper/geoip");
  const prices = require("../../../../config/billing/prices");

  // A request from an address helper/geoip places in this country
  const from = (country, cookies) => {
    geoip.country.and.callFake((ip) => (ip === "203.0.113.1" ? country : null));
    return { ip: "203.0.113.1", cookies: cookies || {} };
  };

  beforeEach(function () {
    spyOn(geoip, "country").and.returnValue(null);
  });

  afterEach(function () {
    prices.CURRENCIES.gbp.offered = false;
    prices.CURRENCIES.eur.offered = false;
  });

  describe("fromCountry", function () {
    it("knows each country's currency", function () {
      expect(currency.fromCountry("GB")).toBe("gbp");
      expect(currency.fromCountry("at")).toBe("eur");
      expect(currency.fromCountry("CH")).toBe("chf");
      expect(currency.fromCountry("JP")).toBe("jpy");
      expect(currency.fromCountry("SE")).toBe("sek");
    });

    it("suggests nothing for other countries", function () {
      expect(currency.fromCountry("US")).toBeNull();
      expect(currency.fromCountry("IN")).toBeNull();
      expect(currency.fromCountry(null)).toBeNull();
    });
  });

  describe("choose", function () {
    it("suggests USD while only USD is offered", function () {
      expect(currency.suggest(from("GB"))).toBe("usd");
      expect(currency.choose(from("GB"), "gbp")).toBe("usd");
    });

    it("suggests an offered currency from the visitor's country", function () {
      prices.CURRENCIES.gbp.offered = true;
      expect(currency.suggest(from("GB"))).toBe("gbp");
      expect(currency.suggest(from("DE"))).toBe("usd");
      expect(currency.suggest(from(null))).toBe("usd");
      expect(currency.suggest({})).toBe("usd");
    });

    it("prefers the currency picked on the page, when it is offered", function () {
      prices.CURRENCIES.gbp.offered = true;
      prices.CURRENCIES.eur.offered = true;
      expect(currency.choose(from("GB"), "EUR")).toBe("eur");
      expect(currency.choose(from("GB"), "usd")).toBe("usd");
      expect(currency.choose(from("GB"), "jpy")).toBe("gbp");
      expect(currency.choose(from("GB"), ["eur"])).toBe("gbp");
    });

    it("then the one kept in the cookie", function () {
      prices.CURRENCIES.gbp.offered = true;
      prices.CURRENCIES.eur.offered = true;
      expect(currency.choose(from("GB", { currency: "eur" }))).toBe("eur");
      expect(currency.choose(from("GB", { currency: "eur" }), "usd")).toBe(
        "usd"
      );
      expect(currency.choose(from("GB", { currency: "jpy" }))).toBe("gbp");
    });
  });
});
