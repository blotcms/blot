describe("helper/stripe", function () {
  const config = require("config");
  const stripe = require("helper/stripe");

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

  describe("clients", function () {
    beforeEach(function () {
      this.secret = config.stripe.secret;
      stripe._reset();
    });

    afterEach(function () {
      config.stripe.secret = this.secret;
      stripe._reset();
    });

    it("are null when Stripe isn't configured", function () {
      config.stripe.secret = "";

      expect(stripe.client()).toBe(null);
      expect(stripe.legacy()).toBe(null);
    });

    it("are made once each, and differ", function () {
      config.stripe.secret = "sk_test_unused";

      expect(stripe.client()).toBe(stripe.client());
      expect(stripe.legacy()).toBe(stripe.legacy());
      expect(stripe.client()).not.toBe(stripe.legacy());
    });

    it("pins the client to API_VERSION", function () {
      config.stripe.secret = "sk_test_unused";

      expect(stripe.client().getApiField("version")).toBe(stripe.API_VERSION);
    });

    it("can be faked one at a time", function () {
      config.stripe.secret = "";
      const fake = { customers: {} };

      stripe._set({ legacy: fake });

      expect(stripe.legacy()).toBe(fake);
      expect(stripe.client()).toBe(null);

      stripe._set({ legacy: null });

      expect(stripe.legacy()).toBe(null);
    });
  });
});
