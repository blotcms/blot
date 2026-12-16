describe("scheduler check-prices", function () {
  const checkPrices = require("../check-prices");

  const XML = `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
  <Cube>
    <Cube time='2026-12-03'>
      <Cube currency='USD' rate='1.1000'/>
      <Cube currency='JPY' rate='170.00'/>
      <Cube currency='GBP' rate='0.8500'/>
      <Cube currency='NOK' rate='11.80'/>
    </Cube>
  </Cube>
</gesmes:Envelope>`;

  const { rates } = checkPrices.parseRates(XML);

  it("reads the ECB's daily reference rates", function () {
    expect(checkPrices.parseRates(XML)).toEqual({
      date: "2026-12-03",
      rates: { EUR: 1, USD: 1.1, JPY: 170, GBP: 0.85, NOK: 11.8 },
    });
  });

  it("refuses rates without USD", function () {
    expect(function () {
      checkPrices.parseRates("<Cube currency='GBP' rate='0.85'/>");
    }).toThrowError(/USD/);
  });

  it("nets off the conversion fee and passes prices that still beat USD", function () {
    const [gbp] = checkPrices.check({
      currencies: { usd: { monthly: 600 }, gbp: { monthly: 500 } },
      rates,
    });

    // £5 at 0.85 GBP to 1.10 USD is $6.47, and $6.21 after 4%
    expect(gbp.usdCents).toBe(647);
    expect(gbp.net).toBe(621);
    expect(gbp.beats).toBe(true);
    expect(gbp.suggested).toBeUndefined();
  });

  it("flags a price below USD after the fee and suggests a round one with headroom", function () {
    const results = checkPrices.check({
      currencies: {
        usd: { monthly: 600 },
        gbp: { monthly: 480 },
        jpy: { monthly: 1000 },
        nok: { monthly: 6000 },
      },
      rates,
    });

    const byCurrency = {};
    for (const result of results) byCurrency[result.currency] = result;

    // £4.80 is $6.21, $5.96 after the fee. £5.36 clears $6.30 after it,
    // which rounds up to £6.
    expect(byCurrency.gbp.beats).toBe(false);
    expect(byCurrency.gbp.suggested).toBe(600);
    expect(byCurrency.gbp.suggestedPrice).toBe("£6");

    // ¥1,000 is $6.47, $6.21 after the fee: fine
    expect(byCurrency.jpy.beats).toBe(true);

    // 60 kr is $5.59: below. 70.4 kr clears it, rounded to fives: 75 kr
    expect(byCurrency.nok.beats).toBe(false);
    expect(byCurrency.nok.suggested).toBe(7500);
  });

  it("rounds suggestions to amounts people expect", function () {
    expect(checkPrices.roundUp(5.36)).toBe(6);
    expect(checkPrices.roundUp(12)).toBe(12);
    expect(checkPrices.roundUp(70.4)).toBe(75);
    expect(checkPrices.roundUp(163)).toBe(170);
    expect(checkPrices.roundUp(1130)).toBe(1200);
  });

  it("does nothing, not even fetching rates, while only USD is offered", async function () {
    const getRates = jasmine.createSpy("getRates");
    const send = jasmine.createSpy("send");

    const result = await checkPrices({
      currencies: checkPrices.offeredCurrencies({
        usd: { monthly: 600, offered: true },
        gbp: { monthly: 500, offered: false },
      }),
      getRates,
      send,
    });

    expect(result.checked).toBe(0);
    expect(getRates).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("checks offered currencies only", function () {
    const offered = checkPrices.offeredCurrencies({
      usd: { monthly: 600, offered: true },
      gbp: { monthly: 500, offered: true },
      eur: { monthly: 600, offered: false },
    });
    expect(Object.keys(offered)).toEqual(["usd", "gbp"]);
  });

  it("emails the maintainer only when a price no longer beats USD", async function () {
    const send = jasmine.createSpy("send").and.returnValue(Promise.resolve());
    const getRates = async () => ({ rates, date: "2026-12-03" });

    await checkPrices({
      currencies: { usd: { monthly: 600 }, gbp: { monthly: 500 } },
      getRates,
      send,
    });
    expect(send).not.toHaveBeenCalled();

    const result = await checkPrices({
      currencies: {
        usd: { monthly: 600 },
        gbp: { monthly: 480 },
        chf: { monthly: 600 },
      },
      getRates,
      send,
    });

    expect(result.flagged.map((flag) => flag.currency)).toEqual(["gbp", "chf"]);
    expect(send).toHaveBeenCalledTimes(1);

    const locals = send.calls.argsFor(0)[1];
    expect(locals.usdPrice).toBe("$6");
    expect(locals.flagged[0].suggestedPrice).toBe("£6");
    expect(locals.flagged[0].usdValue).toBe("$5.96");
    // No ECB rate for CHF in this feed
    expect(locals.flagged[1].missingRate).toBe(true);
  });

  it("renders the email", function () {
    const fs = require("fs");
    const Mustache = require("mustache");
    const template = fs.readFileSync(
      require.resolve("../../helper/email/admin/PRICE_CHECK.txt"),
      "utf-8"
    );
    const text = Mustache.render(template, {
      date: "2026-12-03",
      usdPrice: "$6",
      feePercent: 4,
      headroomPercent: 5,
      flagged: [
        {
          code: "GBP",
          price: "£4.80",
          usdValue: "$5.96",
          suggestedPrice: "£6",
        },
        { code: "CHF", missingRate: true },
      ],
    });

    expect(text.split("\n")[0]).toBe(
      "Price check: 2 price(s) no longer beat USD"
    );
    expect(text).toContain("£4.80 is $5.96 after the fee");
    expect(text).toContain("Suggested new price: £6 a month");
    expect(text).toContain("CHF: the ECB publishes no rate");
  });
});
