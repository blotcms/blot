describe("helper/stripe", function () {
  const config = require("../../config");
  const stripe = require("../stripe");

  // A subscription as API versions since 2025-03-31 return it: the billing
  // period only on its item
  const current = () => ({
    id: "sub_1",
    customer: "cus_1",
    status: "active",
    cancel_at_period_end: false,
    items: {
      object: "list",
      data: [
        {
          id: "si_1",
          quantity: 3,
          current_period_start: 1000,
          current_period_end: 2000,
          plan: { id: "monthly_6", amount: 600, interval: "month" },
          price: { id: "monthly_6", unit_amount: 600 },
        },
      ],
    },
  });

  describe("toStored", function () {
    it("copies the item's plan, quantity and period to the top level", function () {
      const stored = stripe.toStored(current());

      expect(stored.plan).toEqual({
        id: "monthly_6",
        amount: 600,
        interval: "month",
      });
      expect(stored.quantity).toBe(3);
      expect(stored.current_period_start).toBe(1000);
      expect(stored.current_period_end).toBe(2000);
      expect(stored.items).toEqual(current().items);
      expect(stored.status).toBe("active");
    });

    it("leaves the subscription it was given alone", function () {
      const subscription = current();

      stripe.toStored(subscription);

      expect(subscription).toEqual(current());
    });

    it("returns a subscription in today's shape unchanged", function () {
      // 2011-11-17 and 2020-08-27 both give these at the top level
      const subscription = Object.assign(current(), {
        plan: { id: "monthly_6", amount: 600, interval: "month" },
        quantity: 3,
        current_period_start: 1000,
        current_period_end: 2000,
      });

      expect(stripe.toStored(subscription)).toBe(subscription);
    });

    it("keeps top-level fields over the item's", function () {
      const subscription = Object.assign(current(), { quantity: 5 });

      expect(stripe.toStored(subscription).quantity).toBe(5);
    });

    it("returns a subscription without items unchanged", function () {
      const subscription = { id: "sub_1", customer: "cus_1", status: "active" };

      expect(stripe.toStored(subscription)).toBe(subscription);
      expect(stripe.toStored({})).toEqual({});
      expect(stripe.toStored(null)).toBe(null);
      expect(stripe.toStored(undefined)).toBe(undefined);
    });
  });

  describe("invoiceUnpaid", function () {
    it("reads paid on older API versions", function () {
      expect(stripe.invoiceUnpaid({ paid: false, status: "open" })).toBe(true);
      expect(stripe.invoiceUnpaid({ paid: false, status: "void" })).toBe(true);
      expect(stripe.invoiceUnpaid({ paid: true, status: "paid" })).toBe(false);
    });

    it("reads the status on newer ones", function () {
      expect(stripe.invoiceUnpaid({ status: "open" })).toBe(true);
      expect(stripe.invoiceUnpaid({ status: "draft" })).toBe(true);
      expect(stripe.invoiceUnpaid({ status: "uncollectible" })).toBe(true);
      expect(stripe.invoiceUnpaid({ status: "void" })).toBe(true);
      expect(stripe.invoiceUnpaid({ status: "paid" })).toBe(false);
    });
  });

  describe("invoiceOwed", function () {
    it("counts open and uncollectible invoices", function () {
      expect(stripe.invoiceOwed({ status: "open" })).toBe(true);
      expect(stripe.invoiceOwed({ status: "uncollectible" })).toBe(true);
      expect(stripe.invoiceOwed({ paid: false, status: "open" })).toBe(true);
    });

    it("leaves out drafts, void and paid invoices", function () {
      expect(stripe.invoiceOwed({ status: "draft" })).toBe(false);
      expect(stripe.invoiceOwed({ paid: false, status: "draft" })).toBe(false);
      expect(stripe.invoiceOwed({ paid: false, status: "void" })).toBe(false);
      expect(stripe.invoiceOwed({ status: "paid" })).toBe(false);
      expect(stripe.invoiceOwed(null)).toBe(false);
    });
  });

  describe("invoiceRefundTarget", function () {
    it("refunds the charge on older API versions", function () {
      expect(
        stripe.invoiceRefundTarget({ paid: true, charge: "ch_1" })
      ).toEqual({ charge: "ch_1" });
      expect(
        stripe.invoiceRefundTarget({ paid: true, charge: { id: "ch_1" } })
      ).toEqual({ charge: "ch_1" });
    });

    it("refunds the paid payment's PaymentIntent on newer ones", function () {
      const invoice = {
        status: "paid",
        payments: {
          data: [
            { status: "canceled", payment: { payment_intent: "pi_old" } },
            {
              status: "paid",
              payment: { type: "payment_intent", payment_intent: "pi_1" },
            },
          ],
        },
      };

      expect(stripe.invoiceRefundTarget(invoice)).toEqual({
        payment_intent: "pi_1",
      });
    });

    it("refunds a paid payment's charge when it has no PaymentIntent", function () {
      const invoice = {
        status: "paid",
        payments: {
          data: [
            { status: "paid", payment: { type: "charge", charge: "ch_2" } },
          ],
        },
      };

      expect(stripe.invoiceRefundTarget(invoice)).toEqual({ charge: "ch_2" });
    });

    it("is null for an invoice with nothing to refund", function () {
      expect(stripe.invoiceRefundTarget({ paid: true, charge: null })).toBe(
        null
      );
      expect(
        stripe.invoiceRefundTarget({ status: "paid", payments: { data: [] } })
      ).toBe(null);
      expect(stripe.invoiceRefundTarget(null)).toBe(null);
    });
  });

  describe("invoiceSubscription", function () {
    it("reads subscription on older API versions", function () {
      expect(stripe.invoiceSubscription({ subscription: "sub_1" })).toBe(
        "sub_1"
      );
    });

    it("reads parent.subscription_details on newer ones", function () {
      expect(
        stripe.invoiceSubscription({
          parent: {
            type: "subscription_details",
            subscription_details: { subscription: "sub_2" },
          },
        })
      ).toBe("sub_2");
    });

    it("is null for an invoice of no subscription", function () {
      expect(stripe.invoiceSubscription({ parent: null })).toBe(null);
    });
  });

  describe("the client", function () {
    beforeEach(function () {
      this.secret = config.stripe.secret;
      stripe._reset();
    });

    afterEach(function () {
      config.stripe.secret = this.secret;
      stripe._reset();
    });

    it("is null when Stripe isn't configured", function () {
      config.stripe.secret = "";

      expect(stripe.client()).toBe(null);
    });

    it("is made once", function () {
      config.stripe.secret = "sk_test_unused";

      expect(stripe.client()).toBe(stripe.client());
    });

    it("is pinned to API_VERSION", function () {
      config.stripe.secret = "sk_test_unused";

      expect(stripe.API_VERSION).toBe("2026-11-18.endive");
      expect(stripe.client().getApiField("version")).toBe(stripe.API_VERSION);
    });

    it("can be faked", function () {
      config.stripe.secret = "";
      const fake = { customers: {} };

      stripe._set({ client: fake });

      expect(stripe.client()).toBe(fake);

      stripe._set({ client: null });

      expect(stripe.client()).toBe(null);
    });
  });

  describe("retrieveSubscription", function () {
    afterEach(function () {
      stripe._set({ client: null });
    });

    function fake(subscription) {
      const client = {
        subscriptions: {
          retrieve: jasmine
            .createSpy("retrieve")
            .and.returnValue(Promise.resolve(subscription)),
        },
      };
      stripe._set({ client });
      return client;
    }

    async function rejection(promise) {
      try {
        await promise;
      } catch (err) {
        return err;
      }
      throw new Error("Expected a rejection");
    }

    it("reads the customer's subscription", async function () {
      const subscription = { id: "sub_1", customer: "cus_1", status: "active" };
      const client = fake(subscription);

      expect(await stripe.retrieveSubscription("cus_1", "sub_1")).toBe(
        subscription
      );
      expect(client.subscriptions.retrieve).toHaveBeenCalledWith("sub_1", {
        expand: ["items.data.price.currency_options"],
      });
    });

    it("rejects as missing for a cancelled subscription", async function () {
      fake({ id: "sub_1", customer: "cus_1", status: "canceled" });

      const err = await rejection(
        stripe.retrieveSubscription("cus_1", "sub_1")
      );

      expect(err.code).toBe("resource_missing");
      expect(err.type).toBe("StripeInvalidRequestError");
    });

    it("rejects as missing for another customer's subscription", async function () {
      fake({ id: "sub_1", customer: "cus_2", status: "active" });

      const err = await rejection(
        stripe.retrieveSubscription("cus_1", "sub_1")
      );

      expect(err.code).toBe("resource_missing");
    });
  });

  describe("itemChange", function () {
    it("changes the subscription's item when its id is known", function () {
      expect(
        stripe.itemChange(current(), { plan: "yearly_72", quantity: 3 })
      ).toEqual({ items: [{ id: "si_1", price: "yearly_72", quantity: 3 }] });
      expect(stripe.itemChange(current(), { quantity: 2 })).toEqual({
        items: [{ id: "si_1", quantity: 2 }],
      });
    });

    it("uses the top-level parameters otherwise", function () {
      expect(stripe.itemChange({ id: "sub_1" }, { quantity: 2 })).toEqual({
        quantity: 2,
      });
    });
  });

  describe("invoicePaymentIntent", function () {
    it("reads the PaymentIntent of the invoice's payment", function () {
      expect(
        stripe.invoicePaymentIntent({
          payments: {
            data: [
              { is_default: false, payment: { payment_intent: "pi_old" } },
              { is_default: true, payment: { payment_intent: "pi_1" } },
            ],
          },
        })
      ).toBe("pi_1");
    });

    it("reads payment_intent on older API versions", function () {
      expect(stripe.invoicePaymentIntent({ payment_intent: "pi_1" })).toBe(
        "pi_1"
      );
    });

    it("is null for an invoice without one", function () {
      expect(stripe.invoicePaymentIntent({ payments: { data: [] } })).toBe(
        null
      );
    });
  });

  describe("toStored with a multi-currency Price", function () {
    it("keeps only the subscription's currency in currency_options", function () {
      const subscription = current();
      subscription.currency = "eur";
      subscription.items.data[0].price = {
        id: "price_monthly",
        currency: "usd",
        unit_amount: 600,
        currency_options: {
          usd: { unit_amount: 600 },
          eur: { unit_amount: 600 },
          gbp: { unit_amount: 500 },
        },
      };

      const stored = stripe.toStored(subscription);

      expect(stored.items.data[0].price.currency_options).toEqual({
        eur: { unit_amount: 600 },
      });
      // The subscription Stripe returned is left alone
      expect(
        Object.keys(subscription.items.data[0].price.currency_options).length
      ).toBe(3);
    });
  });

  describe("priceFor", function () {
    const plans = require("../../models/plans");

    afterEach(function () {
      stripe._reset();
    });

    function fake(prices) {
      const client = {
        prices: {
          list: jasmine
            .createSpy("list")
            .and.returnValue(Promise.resolve({ data: prices })),
        },
      };
      stripe._set({ client });
      return client;
    }

    it("finds the Price by the plan's lookup_key, once", async function () {
      const client = fake([{ id: "price_m", lookup_key: "blot_monthly" }]);

      expect(await stripe.priceFor(plans.current("month", "eur"))).toBe(
        "price_m"
      );
      expect(await stripe.priceFor(plans.current("month", "gbp"))).toBe(
        "price_m"
      );
      expect(client.prices.list).toHaveBeenCalledTimes(1);
      expect(client.prices.list).toHaveBeenCalledWith({
        lookup_keys: ["blot_monthly"],
        active: true,
        limit: 1,
      });
    });

    it("falls back to the legacy Plan for USD before the Prices exist", async function () {
      fake([]);
      spyOn(console, "warn");

      expect(await stripe.priceFor(plans.current("month", "usd"))).toBe(
        "monthly_6"
      );
      expect(await stripe.priceFor(plans.current("year", "usd"))).toBe(
        "yearly_72"
      );
    });

    it("refuses another currency before the Prices exist", async function () {
      fake([]);
      let error;

      try {
        await stripe.priceFor(plans.current("month", "eur"));
      } catch (err) {
        error = err;
      }

      expect(error && error.message).toContain("no active Price");
    });
  });
});
