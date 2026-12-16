describe("plans", function () {
  const config = require("../../../config");
  const plans = require("../index");
  const prices = require("../../../../config/billing/prices");

  const ENV = [
    "BLOT_PAYPAL_MONTHLY_4",
    "BLOT_PAYPAL_YEARLY_44",
    "BLOT_PAYPAL_MONTHLY_6",
    "BLOT_PAYPAL_YEARLY_72",
  ];

  beforeEach(function () {
    this.env = {};
    for (const name of ENV) this.env[name] = process.env[name];
    this.apiBase = config.paypal.api_base;
    config.paypal.api_base = "https://api.sandbox.paypal.com";
    process.env.BLOT_PAYPAL_MONTHLY_4 = "P-LEGACY-4";
    process.env.BLOT_PAYPAL_YEARLY_44 = "P-LEGACY-44";
    process.env.BLOT_PAYPAL_MONTHLY_6 = "P-ENV-6";
    delete process.env.BLOT_PAYPAL_YEARLY_72;
  });

  afterEach(function () {
    for (const name of ENV) {
      if (this.env[name] === undefined) delete process.env[name];
      else process.env[name] = this.env[name];
    }
    config.paypal.api_base = this.apiBase;
  });

  describe("the price list", function () {
    it("has a monthly and a yearly price in every currency, yearly twelve times monthly", function () {
      for (const currency of Object.keys(prices.CURRENCIES)) {
        const month = plans.current("month", currency);
        const year = plans.current("year", currency);
        expect(month.amount).toBeGreaterThan(0);
        expect(year.amount).toBe(month.amount * 12);
      }
    });

    it("offers every currency it prices", function () {
      const offered = Object.keys(prices.CURRENCIES).filter(
        (currency) => prices.CURRENCIES[currency].offered
      );
      expect(offered).toEqual(Object.keys(prices.CURRENCIES));
    });

    it("has a live PayPal plan for every offered currency PayPal takes", function () {
      for (const [code, entry] of Object.entries(prices.CURRENCIES)) {
        if (!entry.offered || entry.paypal === false) continue;
        expect(entry.paypal.month.live).withContext(code).toMatch(/^P-/);
        expect(entry.paypal.year.live).withContext(code).toMatch(/^P-/);
      }
    });

    it("keeps today's USD prices", function () {
      expect(plans.current("month").amount).toBe(600);
      expect(plans.current("month").stripe.plan).toBe("monthly_6");
      expect(plans.current("year").amount).toBe(7200);
      expect(plans.current("year").stripe.plan).toBe("yearly_72");
    });

    it("counts yen without a minor unit", function () {
      expect(plans.current("month", "jpy").amount).toBe(1100);
      expect(plans.format(1100, "jpy")).toBe("¥1,100");
    });
  });

  describe("fromPaypal", function () {
    it("finds a legacy plan from its environment variable", function () {
      const plan = plans.fromPaypal("P-LEGACY-44");
      expect(plan.interval).toBe("year");
      expect(plan.amount).toBe(4400);
      expect(plan.currency).toBe("usd");
      expect(plan.intervalMs).toBe(365 * 24 * 60 * 60 * 1000);
    });

    it("finds today's plan from its environment variable", function () {
      expect(plans.fromPaypal("P-ENV-6").amount).toBe(600);
      expect(plans.fromPaypal("P-ENV-6").interval).toBe("month");
    });

    it("finds a plan from the ids recorded for this environment", function () {
      const recorded = prices.CURRENCIES.gbp.paypal.year.sandbox;
      const plan = plans.fromPaypal(recorded);
      expect(plan.currency).toBe("gbp");
      expect(plan.interval).toBe("year");
      expect(plan.amount).toBe(6000);
    });

    it("ignores the other environment's ids", function () {
      config.paypal.api_base = "https://api.paypal.com";
      const recorded = prices.CURRENCIES.gbp.paypal.year.sandbox;
      expect(plans.fromPaypal(recorded)).toBeNull();
    });

    it("returns null for a plan that isn't in the list", function () {
      expect(plans.fromPaypal("P-UNKNOWN")).toBeNull();
      expect(plans.fromPaypal(undefined)).toBeNull();
    });
  });

  describe("fromStripe", function () {
    it("finds every legacy plan by id", function () {
      const expected = {
        monthly_2: 200,
        yearly_20: 2000,
        monthly_3: 300,
        yearly_30: 3000,
        monthly_4: 400,
        yearly_44: 4400,
        monthly_5: 500,
        yearly_55: 5500,
        monthly_6: 600,
        yearly_72: 7200,
      };
      for (const [id, amount] of Object.entries(expected)) {
        const plan = plans.fromStripe(id);
        expect(plan.amount).toBe(amount);
        expect(plan.interval).toBe(id.startsWith("monthly") ? "month" : "year");
      }
    });

    it("finds a plan object by its id", function () {
      expect(
        plans.fromStripe({ id: "yearly_44", interval: "year", amount: 4400 })
          .amount
      ).toBe(4400);
    });

    it("finds a Price by lookup key and currency", function () {
      const plan = plans.fromStripe(
        {
          id: "price_123",
          lookup_key: "blot_monthly",
          currency: "usd",
          recurring: { interval: "month" },
          unit_amount: 600,
        },
        "gbp"
      );
      expect(plan.currency).toBe("gbp");
      expect(plan.amount).toBe(500);
    });

    it("describes a superseded Price from its own amounts", function () {
      const plan = plans.fromStripe(
        {
          id: "price_old",
          lookup_key: null,
          currency: "usd",
          recurring: { interval: "year" },
          unit_amount: 7200,
          currency_options: { eur: { unit_amount: 6600 } },
        },
        "eur"
      );
      expect(plan.interval).toBe("year");
      expect(plan.currency).toBe("eur");
      expect(plan.amount).toBe(6600);
    });

    it("returns null for an unknown id", function () {
      expect(plans.fromStripe("monthly_99")).toBeNull();
      expect(plans.fromStripe(null)).toBeNull();
    });
  });

  describe("counterpart", function () {
    it("pairs each legacy plan as config.stripe.plan_map did", function () {
      const pairs = {
        monthly_2: "yearly_20",
        yearly_20: "monthly_2",
        monthly_3: "yearly_30",
        yearly_30: "monthly_3",
        monthly_4: "yearly_44",
        yearly_44: "monthly_4",
        monthly_5: "yearly_55",
        yearly_55: "monthly_5",
        monthly_6: "yearly_72",
        yearly_72: "monthly_6",
      };
      for (const [from, to] of Object.entries(pairs))
        expect(plans.counterpart(plans.fromStripe(from)).stripe.plan).toBe(to);
    });

    it("pairs a currency's prices", function () {
      const year = plans.counterpart(plans.current("month", "nzd"));
      expect(year.interval).toBe("year");
      expect(year.currency).toBe("nzd");
      expect(year.amount).toBe(14400);
    });

    it("has none for a price it can't place", function () {
      expect(plans.counterpart(null)).toBeNull();
      expect(
        plans.counterpart(
          plans.fromStripe({
            id: "price_x",
            recurring: { interval: "month" },
            unit_amount: 700,
            currency: "usd",
          })
        )
      ).toBeNull();
    });
  });

  describe("paypalPlanIdsForSignUp", function () {
    it("includes today's and legacy plans but not unoffered currencies", function () {
      const gbp = prices.CURRENCIES.gbp.offered;
      prices.CURRENCIES.gbp.offered = false;
      try {
        const ids = plans.paypalPlanIdsForSignUp();
        expect(ids).toContain("P-ENV-6");
        expect(ids).toContain("P-LEGACY-4");
        expect(ids).toContain(prices.CURRENCIES.usd.paypal.year.sandbox);
        expect(ids).not.toContain(prices.CURRENCIES.gbp.paypal.month.sandbox);
      } finally {
        prices.CURRENCIES.gbp.offered = gbp;
      }
    });
  });

  describe("format", function () {
    it("shows USD exactly as before", function () {
      expect(plans.format(600, "usd")).toBe("$6");
      expect(plans.format(7200, "usd")).toBe("$72");
    });

    it("shows other currencies in their own format", function () {
      expect(plans.format(600, "eur")).toBe("€6");
      expect(plans.format(500, "gbp")).toBe("£5");
      expect(plans.format(1000, "aud")).toBe("A$10");
    });
  });

  describe("fromSubscription", function () {
    // A subscription to the multi-currency Price as Stripe returns it: the
    // item's plan and price carry the Price's own amount, in USD
    function subscription(currency, priceOverrides) {
      const price = Object.assign(
        {
          id: "price_monthly",
          object: "price",
          lookup_key: "blot_monthly",
          currency: "usd",
          unit_amount: 600,
          recurring: { interval: "month" },
        },
        priceOverrides
      );
      return {
        id: "sub_1",
        currency,
        quantity: 2,
        plan: { id: "price_monthly", amount: 600, currency: "usd" },
        items: {
          data: [
            {
              quantity: 2,
              plan: { id: "price_monthly", amount: 600, currency: "usd" },
              price,
            },
          ],
        },
      };
    }

    it("prices the subscription in the currency it charges, not the Price's USD amount", function () {
      const plan = plans.fromSubscription(subscription("aud"));
      expect(plan.currency).toBe("aud");
      expect(plan.amount).toBe(1000);
      expect(plan.interval).toBe("month");
      expect(plan.legacy).toBe(false);
    });

    it("reads yen without a minor unit", function () {
      expect(plans.fromSubscription(subscription("jpy")).amount).toBe(1100);
    });

    it("prefers the Price's own currency_options when the list has moved on", function () {
      const plan = plans.fromSubscription(
        subscription("eur", { currency_options: { eur: { unit_amount: 500 } } })
      );
      expect(plan.amount).toBe(500);
      expect(plan.currency).toBe("eur");
    });

    it("never falls back to the USD amount for another currency", function () {
      // An older Price whose lookup_key moved on, stored without its
      // currency_options: its amount in EUR can't be told
      expect(
        plans.fromSubscription(subscription("eur", { lookup_key: null }))
      ).toBeNull();
    });

    it("reads a USD subscription on the Price", function () {
      const plan = plans.fromSubscription(subscription("usd"));
      expect(plan.amount).toBe(600);
      expect(plan.currency).toBe("usd");
    });

    it("reads a subscription on a legacy Plan", function () {
      const plan = plans.fromSubscription({
        currency: "usd",
        plan: { id: "monthly_4", amount: 400, interval: "month" },
        items: {
          data: [
            {
              plan: { id: "monthly_4", amount: 400, interval: "month" },
              price: { id: "monthly_4", unit_amount: 400, currency: "usd" },
            },
          ],
        },
      });
      expect(plan.amount).toBe(400);
      expect(plans.counterpart(plan).stripe.plan).toBe("yearly_44");
    });

    it("reads a subscription stored in the 2011 shape, with no items", function () {
      const plan = plans.fromSubscription({
        plan: { id: "yearly_72", amount: 7200, interval: "year" },
      });
      expect(plan.amount).toBe(7200);
      expect(plan.interval).toBe("year");
    });

    it("pairs a currency's monthly subscription with the yearly price in the same currency", function () {
      const year = plans.counterpart(
        plans.fromSubscription(subscription("gbp"))
      );
      expect(year.currency).toBe("gbp");
      expect(year.amount).toBe(6000);
      expect(year.stripe.lookup_key).toBe("blot_yearly");
    });

    it("returns null without a subscription", function () {
      expect(plans.fromSubscription(null)).toBeNull();
      expect(plans.fromSubscription({})).toBeNull();
    });
  });

  describe("offeredCurrencies", function () {
    it("lists USD and the currencies the price list offers", function () {
      const saved = {};
      for (const [code, entry] of Object.entries(prices.CURRENCIES)) {
        saved[code] = entry.offered;
        if (code !== "usd") entry.offered = false;
      }

      try {
        expect(plans.offeredCurrencies()).toEqual(["usd"]);
        expect(plans.isOffered("USD")).toBe(true);
        expect(plans.isOffered("eur")).toBe(false);
        expect(plans.isOffered("xyz")).toBe(false);

        prices.CURRENCIES.eur.offered = true;
        expect(plans.offeredCurrencies()).toEqual(["usd", "eur"]);
        expect(plans.isOffered("eur")).toBe(true);
      } finally {
        for (const [code, flag] of Object.entries(saved))
          prices.CURRENCIES[code].offered = flag;
      }
    });
  });
});
