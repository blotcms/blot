describe("sign-up currency", function () {
  const currency = require("../currency");
  const prices = require("../../../../config/billing/prices");

  const request = (header) => ({ headers: { "accept-language": header } });

  describe("fromAcceptLanguage", function () {
    const from = currency.fromAcceptLanguage;

    it("reads the region of the most preferred language", function () {
      expect(from("en-GB,en;q=0.9")).toBe("gbp");
      expect(from("de-AT")).toBe("eur");
      expect(from("fr-CH, fr;q=0.9")).toBe("chf");
      expect(from("ja-JP")).toBe("jpy");
      expect(from("zh-Hant-HK")).toBe("hkd");
    });

    it("follows the q values, not the order", function () {
      expect(from("en-US;q=0.5, en-AU")).toBe("aud");
    });

    it("stops at a region it doesn't price for", function () {
      expect(from("en-US, en-GB;q=0.8")).toBeNull();
      expect(from("en-IN")).toBeNull();
    });

    it("falls back to a language spoken mostly in one currency's country", function () {
      expect(from("sv")).toBe("sek");
      expect(from("ja")).toBe("jpy");
      expect(from("en, pl;q=0.5")).toBe("pln");
    });

    it("suggests nothing without a header or a hint", function () {
      expect(from(undefined)).toBeNull();
      expect(from("")).toBeNull();
      expect(from("*")).toBeNull();
      expect(from("en")).toBeNull();
      expect(from("de")).toBeNull();
    });
  });

  describe("choose", function () {
    afterEach(function () {
      prices.CURRENCIES.gbp.offered = false;
      prices.CURRENCIES.eur.offered = false;
    });

    it("suggests USD while only USD is offered", function () {
      expect(currency.suggest(request("en-GB"))).toBe("usd");
      expect(currency.choose(request("en-GB"), "gbp")).toBe("usd");
    });

    it("suggests an offered currency from the visitor's language", function () {
      prices.CURRENCIES.gbp.offered = true;
      expect(currency.suggest(request("en-GB"))).toBe("gbp");
      expect(currency.suggest(request("de-DE"))).toBe("usd");
      expect(currency.suggest({ headers: {} })).toBe("usd");
    });

    it("prefers the currency picked on the page, when it is offered", function () {
      prices.CURRENCIES.gbp.offered = true;
      prices.CURRENCIES.eur.offered = true;
      expect(currency.choose(request("en-GB"), "EUR")).toBe("eur");
      expect(currency.choose(request("en-GB"), "usd")).toBe("usd");
      expect(currency.choose(request("en-GB"), "jpy")).toBe("gbp");
      expect(currency.choose(request("en-GB"), ["eur"])).toBe("gbp");
    });
  });
});
