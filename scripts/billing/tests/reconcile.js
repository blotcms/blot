describe("billing reconcile", function () {
  const reconcile = require("../lib/reconcile");
  const stripeClient = require("../lib/stripe");
  const prices = require("../../../config/billing/prices");

  // A Price as Stripe returns it, with currency_options expanded (Stripe
  // includes the Price's own currency there)
  function stripePrice(want, overrides = {}) {
    const currency_options = { usd: { unit_amount: want.unit_amount } };
    for (const [currency, option] of Object.entries(want.currency_options))
      currency_options[currency] = { unit_amount: option.unit_amount };

    return Object.assign(
      {
        id: "price_" + want.lookup_key,
        object: "price",
        active: true,
        livemode: false,
        product: "blot",
        lookup_key: want.lookup_key,
        currency: "usd",
        unit_amount: want.unit_amount,
        recurring: { interval: want.interval, interval_count: 1 },
        currency_options,
      },
      overrides
    );
  }

  describe("Stripe", function () {
    const desired = reconcile.stripeDesired();

    it("wants one USD Price per interval with every other currency as an option", function () {
      expect(desired.prices.map((price) => price.lookup_key)).toEqual([
        "blot_monthly",
        "blot_yearly",
      ]);
      const [monthly, yearly] = desired.prices;
      expect(monthly.unit_amount).toBe(600);
      expect(yearly.unit_amount).toBe(7200);
      expect(monthly.currency_options.jpy.unit_amount).toBe(1100);
      expect(yearly.currency_options.gbp.unit_amount).toBe(6000);
      expect(monthly.currency_options.usd).toBeUndefined();
      expect(Object.keys(monthly.currency_options).length).toBe(
        Object.keys(prices.CURRENCIES).length - 1
      );
    });

    it("creates the Product and Prices when nothing exists", function () {
      const plan = reconcile.planStripe(desired, {
        product: null,
        prices: { blot_monthly: null, blot_yearly: null },
      });

      expect(plan.actions.map((action) => action.type)).toEqual([
        "create_product",
        "create_price",
        "create_price",
      ]);
      expect(plan.actions[0].params).toEqual({ id: "blot", name: "Blot" });

      const price = plan.actions[1].params;
      expect(price.product).toBe("blot");
      expect(price.lookup_key).toBe("blot_monthly");
      expect(price.recurring).toEqual({ interval: "month", interval_count: 1 });
      expect(price.transfer_lookup_key).toBeUndefined();
      expect(price.currency_options.gbp).toEqual({ unit_amount: 500 });
    });

    it("changes nothing when Stripe already matches", function () {
      const plan = reconcile.planStripe(desired, {
        product: { id: "blot", active: true },
        prices: {
          blot_monthly: stripePrice(desired.prices[0]),
          blot_yearly: stripePrice(desired.prices[1]),
        },
      });
      expect(plan.actions).toEqual([]);
      expect(plan.ok.map((ok) => ok.id)).toEqual([
        "price_blot_monthly",
        "price_blot_yearly",
      ]);
    });

    it("replaces a Price whose amount changed and moves its lookup key, leaving the old one", function () {
      const old = stripePrice(desired.prices[0]);
      old.currency_options.gbp.unit_amount = 450;

      const plan = reconcile.planStripe(desired, {
        product: { id: "blot", active: true },
        prices: {
          blot_monthly: old,
          blot_yearly: stripePrice(desired.prices[1]),
        },
      });

      expect(plan.actions.length).toBe(1);
      const action = plan.actions[0];
      expect(action.type).toBe("create_price");
      expect(action.replaces).toBe(old.id);
      expect(action.reason).toContain("gbp 450, want 500");
      expect(action.params.transfer_lookup_key).toBe(true);
      expect(action.params.currency_options.gbp.unit_amount).toBe(500);
    });

    it("replaces a Price missing a currency or with one the list dropped", function () {
      const missing = stripePrice(desired.prices[0]);
      delete missing.currency_options.hkd;
      const extra = stripePrice(desired.prices[1]);
      extra.currency_options.brl = { unit_amount: 3000 };

      const plan = reconcile.planStripe(desired, {
        product: { id: "blot", active: true },
        prices: { blot_monthly: missing, blot_yearly: extra },
      });

      expect(plan.actions.map((action) => action.reason)).toEqual([
        "hkd missing, want 5000",
        "brl 3000 (not in the list)",
      ]);
    });

    it("replaces a Price that is inactive or on another product", function () {
      const plan = reconcile.planStripe(desired, {
        product: { id: "blot", active: true },
        prices: {
          blot_monthly: stripePrice(desired.prices[0], { active: false }),
          blot_yearly: stripePrice(desired.prices[1], { product: "prod_x" }),
        },
      });
      expect(plan.actions.map((action) => action.reason)).toEqual([
        "inactive",
        "on product prod_x",
      ]);
    });

    it("refuses to work on an archived Product", function () {
      expect(function () {
        reconcile.planStripe(desired, {
          product: { id: "blot", active: false },
          prices: {},
        });
      }).toThrowError(/archived/);
    });

    it("counts subscriptions per Price, skipping ended ones", function () {
      const monthly = stripePrice(desired.prices[0]);
      const groups = reconcile.countStripe([
        {
          status: "active",
          currency: "usd",
          items: { data: [{ price: monthly, quantity: 2 }] },
        },
        {
          status: "past_due",
          currency: "usd",
          items: { data: [{ price: monthly, quantity: 1 }] },
        },
        {
          status: "active",
          currency: "gbp",
          items: { data: [{ price: monthly, quantity: 1 }] },
        },
        {
          status: "canceled",
          currency: "usd",
          items: { data: [{ price: monthly, quantity: 5 }] },
        },
        {
          status: "active",
          currency: "usd",
          items: {
            data: [
              {
                plan: { id: "monthly_4", interval: "month", amount: 400 },
                quantity: 3,
              },
            ],
          },
        },
      ]);

      expect(groups[0]).toEqual({
        price: monthly.id,
        lookup_key: "blot_monthly",
        currency: "usd",
        interval: "month",
        amount: 600,
        subscriptions: 2,
        sites: 3,
        statuses: { active: 1, past_due: 1 },
      });
      expect(groups.find((group) => group.currency === "gbp").amount).toBe(500);
      expect(groups.find((group) => group.price === "monthly_4").sites).toBe(3);
      expect(groups.length).toBe(3);
    });

    it("encodes nested parameters as Stripe expects", function () {
      expect(
        stripeClient.toQuery({
          lookup_keys: ["a", "b"],
          currency_options: { gbp: { unit_amount: 500 } },
          transfer_lookup_key: true,
          skipped: undefined,
        })
      ).toBe(
        "lookup_keys%5B0%5D=a&lookup_keys%5B1%5D=b&currency_options%5Bgbp%5D%5Bunit_amount%5D=500&transfer_lookup_key=true"
      );
    });

    it("tells live keys from test keys", function () {
      expect(stripeClient.modeOf("rk_test_abc")).toBe("test");
      expect(stripeClient.modeOf("sk_live_abc")).toBe("live");
      expect(function () {
        stripeClient.modeOf("pk_test_abc");
      }).toThrow();
    });

    it("won't write with a live key unless told --live", async function () {
      const main = require("../stripe");
      spyOn(console, "log");
      let error;
      try {
        await main(["--apply"], { BLOT_STRIPE_PRICES_SECRET: "rk_live_abc" });
      } catch (err) {
        error = err;
      }
      expect(error && error.message).toMatch(/--live/);
    });

    it("prefers the price scripts' own key", function () {
      expect(
        stripeClient.keyFromEnv({
          BLOT_STRIPE_PRICES_SECRET: "rk_test_prices",
          BLOT_STRIPE_SECRET: "sk_test_app",
        })
      ).toBe("rk_test_prices");
      expect(
        stripeClient.keyFromEnv({ BLOT_STRIPE_SECRET: "sk_test_app" })
      ).toBe("sk_test_app");
    });
  });

  describe("PayPal", function () {
    // A plan as PayPal returns it, with its billing cycles
    function paypalPlan(id, want, overrides = {}) {
      return Object.assign(
        {
          id,
          product_id: "BLOT-SUBSCRIPTION",
          status: "ACTIVE",
          quantity_supported: true,
          create_time: "2026-12-01T00:00:00Z",
          billing_cycles: [
            {
              tenure_type: "REGULAR",
              sequence: 1,
              frequency: {
                interval_unit: want.interval.toUpperCase(),
                interval_count: 1,
              },
              pricing_scheme: {
                fixed_price: {
                  value: reconcile.toPaypalValue(want.amount, want.currency),
                  currency_code: want.currency.toUpperCase(),
                },
              },
            },
          ],
        },
        overrides
      );
    }

    const list = {
      PAYPAL_PRODUCT: prices.PAYPAL_PRODUCT,
      LOOKUP_KEYS: prices.LOOKUP_KEYS,
      CURRENCIES: {
        usd: {
          monthly: 600,
          paypalEnv: {
            month: "BLOT_PAYPAL_MONTHLY_6",
            year: "BLOT_PAYPAL_YEARLY_72",
          },
          paypal: {
            month: { sandbox: null, live: null },
            year: { sandbox: "P-USD-YEAR", live: null },
          },
        },
        jpy: {
          monthly: 1100,
          paypal: {
            month: { sandbox: "P-JPY-MONTH", live: null },
            year: { sandbox: null, live: null },
          },
        },
      },
    };

    it("formats amounts as PayPal expects", function () {
      expect(reconcile.toPaypalValue(500, "gbp")).toBe("5.00");
      expect(reconcile.toPaypalValue(1100, "jpy")).toBe("1100");
      expect(reconcile.fromPaypalValue("5.00", "gbp")).toBe(500);
      expect(reconcile.fromPaypalValue("13200", "jpy")).toBe(13200);
    });

    it("wants one plan per currency and interval, with the ids it knows", function () {
      const desired = reconcile.paypalDesired("sandbox", list, {
        BLOT_PAYPAL_MONTHLY_6: "P-ENV-6",
      });
      expect(
        desired.map((want) => [
          want.currency,
          want.interval,
          want.amount,
          want.ids,
        ])
      ).toEqual([
        ["usd", "month", 600, ["P-ENV-6"]],
        ["usd", "year", 7200, ["P-USD-YEAR"]],
        ["jpy", "month", 1100, ["P-JPY-MONTH"]],
        ["jpy", "year", 13200, []],
      ]);
    });

    it("creates the missing plans and the product, and checks the known ones", function () {
      const desired = reconcile.paypalDesired("sandbox", list, {
        BLOT_PAYPAL_MONTHLY_6: "P-ENV-6",
      });
      const plan = reconcile.planPaypal(desired, {
        product: null,
        plans: [
          paypalPlan("P-ENV-6", desired[0], { product_id: "OLD" }),
          paypalPlan("P-USD-YEAR", desired[1]),
          paypalPlan("P-JPY-MONTH", desired[2]),
        ],
      });

      expect(plan.ok.map((ok) => ok.id)).toEqual([
        "P-ENV-6",
        "P-USD-YEAR",
        "P-JPY-MONTH",
      ]);
      expect(plan.problems).toEqual([]);
      expect(plan.actions.map((action) => action.type)).toEqual([
        "create_product",
        "create_plan",
      ]);

      const body = plan.actions[1].body;
      expect(body.product_id).toBe("BLOT-SUBSCRIPTION");
      expect(body.quantity_supported).toBe(true);
      expect(body.billing_cycles[0].frequency).toEqual({
        interval_unit: "YEAR",
        interval_count: 1,
      });
      expect(body.billing_cycles[0].pricing_scheme.fixed_price).toEqual({
        value: "13200",
        currency_code: "JPY",
      });
    });

    it("finds an existing plan to paste rather than creating one", function () {
      const desired = reconcile.paypalDesired("live", list, {});
      const usdMonth = desired[0];
      const plan = reconcile.planPaypal(desired, {
        product: { id: "BLOT-SUBSCRIPTION" },
        plans: [
          paypalPlan("P-INACTIVE", usdMonth, { status: "INACTIVE" }),
          paypalPlan("P-LEGACY-6", usdMonth, {
            product_id: "OLD",
            create_time: "2020-01-01T00:00:00Z",
          }),
          paypalPlan("P-OURS-6", usdMonth),
        ],
      });

      expect(plan.found.map((found) => found.id)).toEqual(["P-OURS-6"]);
      expect(plan.actions.map((action) => action.want.currency)).toEqual([
        "usd",
        "jpy",
        "jpy",
      ]);
    });

    it("reports a known plan that no longer matches and never changes it", function () {
      const desired = reconcile.paypalDesired("sandbox", list, {});
      const usdYear = desired[1];
      const plan = reconcile.planPaypal(desired, {
        product: { id: "BLOT-SUBSCRIPTION" },
        plans: [
          paypalPlan(
            "P-USD-YEAR",
            Object.assign({}, usdYear, { amount: 6600 })
          ),
        ],
      });

      expect(
        plan.problems.map((problem) => [problem.id, problem.reason])
      ).toEqual([
        ["P-USD-YEAR", "6600, want 7200"],
        ["P-JPY-MONTH", "not found"],
      ]);
      expect(
        plan.actions.some((action) =>
          ["P-USD-YEAR", "P-JPY-MONTH"].includes(action.id)
        )
      ).toBe(false);
    });

    it("doesn't accept a plan shaped differently from Blot's", function () {
      const want = { currency: "usd", interval: "month", amount: 600 };
      const trial = paypalPlan("P-TRIAL", want);
      trial.billing_cycles.unshift({ tenure_type: "TRIAL" });
      expect(reconcile.paypalMismatch(want, trial)).toContain("not a plain");
      expect(
        reconcile.paypalMismatch(
          want,
          paypalPlan("P-NOQ", want, { quantity_supported: false })
        )
      ).toBe("no quantity");
    });
  });
});
