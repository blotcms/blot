// Stripe's and PayPal's last word before an account is warned of its
// deletion or removed: a reason to keep it, or null to let it go. Stripe is
// a fake client (helper/stripe's _set) and PayPal a fetch spy.
describe("user providerCheck", function () {
  const providerCheck = require("../providerCheck");
  const config = require("../../../config");

  const DAY = 24 * 60 * 60 * 1000;
  const NOW = Date.UTC(2026, 11, 16);
  const seconds = (ms) => Math.floor(ms / 1000);

  const CANCELLED = { reason: "cancelled" };
  const OVERDUE = { reason: "overdue", provider: null };

  beforeEach(function () {
    const test = this;

    this.subscriptions = [];
    this.list = jasmine.createSpy("subscriptions.list").and.callFake(() => ({
      autoPagingEach: async (fn) => test.subscriptions.forEach(fn),
    }));
    providerCheck._setStripe({ subscriptions: { list: this.list } });

    this.paypalDefaults = Object.assign({}, config.paypal);
    config.paypal.api_base = "https://api.paypal.test";
    config.paypal.client_id = "client";
    config.paypal.secret = "secret";

    this.paypal = null;
    this.paypalStatus = 200;
    spyOn(global, "fetch").and.callFake(async () => ({
      status: test.paypalStatus,
      ok: test.paypalStatus >= 200 && test.paypalStatus < 300,
      json: async () => test.paypal,
    }));

    this.uid = "user_providercheck_" + Math.random().toString(36).slice(2);
  });

  afterEach(function () {
    providerCheck._setStripe(null);
    Object.assign(config.paypal, this.paypalDefaults);
  });

  // Jasmine 3.3 has no toBeRejectedWithError
  async function rejection(promise) {
    try {
      await promise;
    } catch (err) {
      return err;
    }
    return null;
  }

  function stripeUser(test) {
    return {
      uid: test.uid,
      subscription: { id: "sub_1", customer: "cus_1", status: "past_due" },
      paypal: {},
    };
  }

  function paypalUser(test) {
    return { uid: test.uid, subscription: {}, paypal: { id: "I-PAYPAL" } };
  }

  describe("Stripe", function () {
    it("lists every subscription of the customer, not only the stored one", async function () {
      await providerCheck(stripeUser(this), CANCELLED, NOW);

      expect(this.list).toHaveBeenCalledWith({
        customer: "cus_1",
        status: "all",
        limit: 100,
        expand: ["data.latest_invoice"],
      });
    });

    it("keeps an account with an active, trialing or paused subscription", async function () {
      for (const subscription of [
        { id: "sub_2", status: "active" },
        { id: "sub_2", status: "trialing" },
        { id: "sub_2", status: "paused" },
        {
          id: "sub_2",
          status: "canceled",
          pause_collection: { behavior: "void" },
        },
      ]) {
        this.subscriptions = [subscription];
        expect(await providerCheck(stripeUser(this), CANCELLED, NOW)).toContain(
          "sub_2"
        );
        expect(await providerCheck(stripeUser(this), OVERDUE, NOW)).toContain(
          "sub_2"
        );
      }
    });

    it("lets go a cancelled account a month after its paid period ended", async function () {
      this.subscriptions = [
        {
          id: "sub_1",
          status: "canceled",
          ended_at: seconds(NOW - 40 * DAY),
          current_period_end: seconds(NOW - 35 * DAY),
        },
      ];

      expect(await providerCheck(stripeUser(this), CANCELLED, NOW)).toBeNull();
    });

    it("keeps a cancelled account until a month after the period it paid for", async function () {
      // Cancelled at once, with a fortnight of the paid period left
      this.subscriptions = [
        {
          id: "sub_1",
          status: "canceled",
          ended_at: seconds(NOW - 40 * DAY),
          current_period_end: seconds(NOW - 26 * DAY),
        },
      ];

      expect(await providerCheck(stripeUser(this), CANCELLED, NOW)).toContain(
        "ended"
      );
    });

    it("doesn't count a period whose renewal was never paid", async function () {
      this.subscriptions = [
        {
          id: "sub_1",
          status: "canceled",
          ended_at: seconds(NOW - 40 * DAY),
          current_period_end: seconds(NOW - 5 * DAY),
          latest_invoice: {
            billing_reason: "subscription_cycle",
            status: "void",
          },
        },
      ];

      expect(await providerCheck(stripeUser(this), CANCELLED, NOW)).toBeNull();
    });

    it("leaves a cancelled account Stripe is still collecting from to the overdue rules", async function () {
      for (const status of ["past_due", "unpaid", "incomplete"]) {
        this.subscriptions = [{ id: "sub_1", status: status }];
        expect(await providerCheck(stripeUser(this), CANCELLED, NOW)).toContain(
          status
        );
      }
    });

    it("lets go an overdue account whose subscription Stripe still shows overdue", async function () {
      for (const status of ["past_due", "unpaid"]) {
        this.subscriptions = [{ id: "sub_1", status: status }];
        expect(await providerCheck(stripeUser(this), OVERDUE, NOW)).toBeNull();
      }
    });

    it("keeps an overdue account whose stored subscription Stripe no longer has", async function () {
      this.subscriptions = [];

      expect(await providerCheck(stripeUser(this), OVERDUE, NOW)).toContain(
        "missing, not overdue"
      );
    });

    it("lets go an account whose Stripe customer is already gone", async function () {
      this.list.and.callFake(() => ({
        autoPagingEach: async () => {
          const err = new Error("No such customer");
          err.code = "resource_missing";
          throw err;
        },
      }));

      expect(await providerCheck(stripeUser(this), CANCELLED, NOW)).toBeNull();
    });

    it("rejects, keeping the account, when Stripe can't be reached", async function () {
      this.list.and.callFake(() => ({
        autoPagingEach: async () => {
          throw new Error("ECONNRESET");
        },
      }));

      expect(
        String(await rejection(providerCheck(stripeUser(this), CANCELLED, NOW)))
      ).toMatch("ECONNRESET");
    });

    it("asks nothing of Stripe for an account without a customer", async function () {
      this.paypal = { id: "I-PAYPAL", status: "EXPIRED" };

      expect(await providerCheck(paypalUser(this), CANCELLED, NOW)).toBeNull();
      expect(this.list).not.toHaveBeenCalled();
    });
  });

  describe("PayPal", function () {
    it("reads the subscription PayPal has", async function () {
      this.paypal = { id: "I-PAYPAL", status: "EXPIRED" };

      await providerCheck(paypalUser(this), CANCELLED, NOW);

      expect(String(fetch.calls.argsFor(0)[0])).toContain(
        "https://api.paypal.test/v1/billing/subscriptions/I-PAYPAL"
      );
    });

    it("keeps an account whose subscription PayPal shows active", async function () {
      this.paypal = { id: "I-PAYPAL", status: "ACTIVE" };

      expect(await providerCheck(paypalUser(this), CANCELLED, NOW)).toContain(
        "ACTIVE"
      );
    });

    it("keeps an account in any status it doesn't know", async function () {
      this.paypal = { id: "I-PAYPAL", status: "APPROVAL_PENDING" };

      expect(await providerCheck(paypalUser(this), CANCELLED, NOW)).toContain(
        "APPROVAL_PENDING"
      );
    });

    it("lets go a cancelled subscription a month after the period its last payment bought", async function () {
      // A plan Blot doesn't know counts as yearly
      this.paypal = {
        id: "I-PAYPAL",
        status: "CANCELLED",
        plan_id: "P-UNKNOWN",
        billing_info: {
          last_payment: {
            time: new Date(NOW - 400 * DAY).toISOString(),
          },
        },
      };

      expect(await providerCheck(paypalUser(this), CANCELLED, NOW)).toBeNull();
    });

    it("keeps a cancelled subscription whose last payment bought time that hasn't run out", async function () {
      this.paypal = {
        id: "I-PAYPAL",
        status: "CANCELLED",
        plan_id: "P-UNKNOWN",
        billing_info: {
          last_payment: {
            time: new Date(NOW - 200 * DAY).toISOString(),
          },
        },
      };

      expect(await providerCheck(paypalUser(this), CANCELLED, NOW)).toContain(
        "paid through"
      );
    });

    it("lets go a subscription PayPal no longer has", async function () {
      this.paypalStatus = 404;

      expect(await providerCheck(paypalUser(this), CANCELLED, NOW)).toBeNull();
    });

    it("rejects, keeping the account, when PayPal answers with an error", async function () {
      this.paypalStatus = 500;

      expect(
        String(await rejection(providerCheck(paypalUser(this), CANCELLED, NOW)))
      ).toMatch(/500/);
    });

    it("rejects, keeping the account, when PayPal can't be reached", async function () {
      fetch.and.callFake(async () => {
        throw new Error("offline");
      });

      expect(
        String(await rejection(providerCheck(paypalUser(this), CANCELLED, NOW)))
      ).toMatch("offline");
    });
  });
});
