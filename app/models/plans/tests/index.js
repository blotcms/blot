describe("plans", function () {
  const config = require("config");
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

    it("offers only USD for now", function () {
      const offered = Object.keys(prices.CURRENCIES).filter(
        (currency) => prices.CURRENCIES[currency].offered
      );
      expect(offered).toEqual(["usd"]);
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
      const ids = plans.paypalPlanIdsForSignUp();
      expect(ids).toContain("P-ENV-6");
      expect(ids).toContain("P-LEGACY-4");
      expect(ids).toContain(prices.CURRENCIES.usd.paypal.year.sandbox);
      expect(ids).not.toContain(prices.CURRENCIES.gbp.paypal.month.sandbox);
    });
  });

  describe("format", function () {
    it("shows USD exactly as before", function () {
      expect(plans.format(600, "usd")).toBe("$6");
      expect(plans.format(7200, "usd")).toBe("$72");
    });
  });
});
