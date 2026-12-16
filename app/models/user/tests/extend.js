const extend = require("../extend");
const prettyDate = require("../../../helper/prettyDate");
const prettyPrice = require("../../../helper/prettyPrice");

describe("user extend", function () {
  function createUser(overrides) {
    return Object.assign(
      {
        uid: "user_extend_test",
        email: "extend@example.com",
        blogs: ["blog1"],
        isDisabled: false,
        lastSession: "",
        passwordHash: "hash123",
        created: Date.now(),
        welcomeEmailSent: true,
        subscription: {},
        paypal: {},
      },
      overrides
    );
  }

  describe("sensitive field removal", function () {
    it("removes passwordHash", function () {
      const user = createUser({ passwordHash: "secrethash" });
      extend(user);
      expect(user.passwordHash).toBeUndefined();
    });

    it("removes credentials", function () {
      const user = createUser({ credentials: { key: "secret" } });
      extend(user);
      expect(user.credentials).toBeUndefined();
    });

    it("removes created", function () {
      const user = createUser({ created: 1234567890 });
      extend(user);
      expect(user.created).toBeUndefined();
    });

    it("removes welcomeEmailSent", function () {
      const user = createUser({ welcomeEmailSent: true });
      extend(user);
      expect(user.welcomeEmailSent).toBeUndefined();
    });

    it("sets hasPassword true when passwordHash exists", function () {
      const user = createUser({ passwordHash: "hash123" });
      extend(user);
      expect(user.hasPassword).toBe(true);
    });

    it("sets hasPassword false when passwordHash is empty", function () {
      const user = createUser({ passwordHash: "" });
      extend(user);
      expect(user.hasPassword).toBe(false);
    });
  });

  describe("blog plurality", function () {
    it("sets multipleBlogs false for single blog", function () {
      const user = createUser({ blogs: ["blog1"] });
      extend(user);
      expect(user.multipleBlogs).toBe(false);
      expect(user.s).toEqual("");
      expect(user.are).toEqual("is");
    });

    it("sets multipleBlogs true for multiple blogs", function () {
      const user = createUser({ blogs: ["blog1", "blog2"] });
      extend(user);
      expect(user.multipleBlogs).toBe(true);
      expect(user.s).toEqual("s");
      expect(user.are).toEqual("are");
    });

    it("sets multipleBlogs true for zero blogs", function () {
      const user = createUser({ blogs: [] });
      extend(user);
      expect(user.multipleBlogs).toBe(true);
    });
  });

  describe("Stripe subscription", function () {
    it("sets isSubscribed for active subscription", function () {
      const user = createUser({
        subscription: {
          status: "active",
          customer: "cus_123",
          plan: { amount: 4400, interval: "year" },
          quantity: 1,
        },
      });
      extend(user);
      expect(user.isSubscribed).toBe(true);
    });

    it("sets isSubscribed for trialing subscription", function () {
      const user = createUser({
        subscription: {
          status: "trialing",
          customer: "cus_123",
          plan: { amount: 4400, interval: "year" },
          quantity: 1,
        },
      });
      extend(user);
      expect(user.isSubscribed).toBe(true);
    });

    it("sets willCancel when cancel_at_period_end is true", function () {
      const user = createUser({
        subscription: {
          status: "active",
          cancel_at_period_end: true,
          customer: "cus_123",
          plan: { amount: 4400, interval: "year" },
          quantity: 1,
        },
      });
      extend(user);
      expect(user.willCancel).toBe(true);
      expect(user.cancel_at_period_end).toBe(true);
      expect(user.isSubscribed).toBeUndefined();
    });

    it("sets isFreeForLife when no customer and no paypal", function () {
      const user = createUser({
        subscription: { status: "active" },
        paypal: {},
      });
      extend(user);
      expect(user.isFreeForLife).toBe(true);
    });

    it("sets isUnpaid for unpaid status", function () {
      const user = createUser({
        subscription: {
          status: "unpaid",
          customer: "cus_123",
        },
      });
      extend(user);
      expect(user.isUnpaid).toBe(true);
      expect(user.needsToPay).toBe(true);
    });

    it("sets isPastDue for past_due status", function () {
      const user = createUser({
        subscription: {
          status: "past_due",
          customer: "cus_123",
        },
      });
      extend(user);
      expect(user.isPastDue).toBe(true);
      expect(user.needsToPay).toBe(true);
    });

    it("sets isMonthly for monthly interval", function () {
      const user = createUser({
        subscription: {
          status: "active",
          customer: "cus_123",
          plan: { amount: 500, interval: "month" },
          quantity: 1,
        },
      });
      extend(user);
      expect(user.isMonthly).toBe(true);
    });

    it("calculates totalFee correctly", function () {
      const user = createUser({
        subscription: {
          status: "active",
          customer: "cus_123",
          plan: { amount: 4400, interval: "year" },
          quantity: 2,
        },
      });
      extend(user);
      expect(user.totalFee).toBe(8800);
    });

    it("sets pretty fields for subscription", function () {
      const currentPeriodEnd = Math.floor(Date.now() / 1000) + 86400;
      const user = createUser({
        subscription: {
          status: "active",
          customer: "cus_123",
          plan: { amount: 4400, interval: "year" },
          quantity: 2,
          current_period_end: currentPeriodEnd,
        },
      });
      extend(user);
      expect(user.pretty.amount).toBe(2);
      expect(user.pretty.s).toEqual("s");
      expect(user.pretty.interval).toEqual("year");
      expect(user.pretty.price).toEqual(prettyPrice(4400 * 2));
      expect(user.pretty.unit_price).toEqual(prettyPrice(4400));
      expect(user.pretty.several).toBe(true);
      expect(user.pretty.expiry).toEqual(prettyDate(currentPeriodEnd * 1000));
    });

    it("prices one site in the subscription's own currency", function () {
      const user = createUser({
        subscription: {
          status: "active",
          customer: "cus_123",
          currency: "eur",
          quantity: 3,
          items: {
            data: [
              {
                quantity: 3,
                price: {
                  id: "price_1",
                  lookup_key: "blot_monthly",
                  currency: "usd",
                  unit_amount: 600,
                  recurring: { interval: "month" },
                  currency_options: { eur: { unit_amount: 600 } },
                },
              },
            ],
          },
          plan: { amount: 600, currency: "usd", interval: "month" },
        },
      });
      extend(user);
      expect(user.pretty.unit_price).toEqual(prettyPrice(600, "eur"));
      expect(user.pretty.price).toEqual(prettyPrice(1800, "eur"));
    });

    it("sets pretty.s empty for quantity 1", function () {
      const user = createUser({
        subscription: {
          status: "active",
          customer: "cus_123",
          plan: { amount: 4400, interval: "year" },
          quantity: 1,
        },
      });
      extend(user);
      expect(user.pretty.s).toEqual("");
    });
  });

  describe("PayPal subscription", function () {
    let originalEnv;

    // Deterministic, test-only plan IDs so these specs exercise the real
    // code path regardless of whether BLOT_PAYPAL_* secrets are configured
    // in the environment running the tests (they aren't in CI). The price
    // list (config/billing/prices.js) reads the legacy plans' ids from
    // these variables.
    const testPlans = {
      monthly_4: "P-TEST-MONTHLY-4",
      yearly_44: "P-TEST-YEARLY-44",
    };

    beforeEach(function () {
      originalEnv = {
        BLOT_PAYPAL_MONTHLY_4: process.env.BLOT_PAYPAL_MONTHLY_4,
        BLOT_PAYPAL_YEARLY_44: process.env.BLOT_PAYPAL_YEARLY_44,
      };
      process.env.BLOT_PAYPAL_MONTHLY_4 = testPlans.monthly_4;
      process.env.BLOT_PAYPAL_YEARLY_44 = testPlans.yearly_44;
    });

    afterEach(function () {
      for (const name in originalEnv) {
        if (originalEnv[name] === undefined) delete process.env[name];
        else process.env[name] = originalEnv[name];
      }
    });

    it("shows the price and interval of a legacy plan", function () {
      const user = createUser({
        subscription: {},
        paypal: {
          status: "ACTIVE",
          plan_id: testPlans.yearly_44,
          quantity: "2",
          billing_info: {
            next_billing_time: new Date(Date.now() + 86400000).toISOString(),
          },
        },
      });
      extend(user);
      expect(user.totalFee).toBe(8800);
      expect(user.pretty.price).toBe("$88");
      expect(user.pretty.unit_price).toBe("$44");
      expect(user.pretty.several).toBe(true);
      expect(user.pretty.interval).toBe("year");
    });

    it("doesn't crash on a plan that isn't in the price list", function () {
      const user = createUser({
        subscription: {},
        paypal: {
          status: "ACTIVE",
          plan_id: "P-NOT-IN-THE-PRICE-LIST",
          quantity: "1",
          billing_info: {
            next_billing_time: new Date(Date.now() + 86400000).toISOString(),
          },
        },
      });
      extend(user);
      expect(user.isSubscribed).toBe(true);
      expect(user.totalFee).toBe(0);
      expect(user.pretty.price).toBeUndefined();
    });

    it("sets isSubscribed for ACTIVE paypal status", function () {
      const user = createUser({
        subscription: {},
        paypal: {
          status: "ACTIVE",
          plan_id: testPlans.yearly_44,
          quantity: "1",
          billing_info: {
            next_billing_time: new Date(Date.now() + 86400000).toISOString(),
          },
        },
      });
      extend(user);
      expect(user.isSubscribed).toBe(true);
    });

    it("keeps a Stripe customer's plan over a historical PayPal record", function () {
      const user = createUser({
        subscription: {
          customer: "cus_1",
          status: "active",
          quantity: 2,
          plan: { amount: 400, interval: "month" },
          current_period_end: Math.floor(Date.now() / 1000) + 86400,
        },
        paypal: {
          status: "CANCELLED",
          plan_id: testPlans.yearly_44,
          quantity: "1",
          billing_info: {
            last_payment: {
              time: new Date(Date.now() - 86400000).toISOString(),
            },
          },
        },
      });
      extend(user);
      expect(user.isMonthly).toBe(true);
      expect(user.totalFee).toBe(800);
      expect(user.pretty.amount).toBe(2);
      expect(user.willCancel).toBeUndefined();
    });

    it("sets willCancel for CANCELLED paypal status", function () {
      const user = createUser({
        subscription: {},
        paypal: {
          status: "CANCELLED",
          plan_id: testPlans.yearly_44,
          quantity: "1",
          billing_info: {
            last_payment: { time: new Date().toISOString() },
          },
        },
      });
      extend(user);
      expect(user.willCancel).toBe(true);
      expect(user.cancel_at_period_end).toBe(true);
    });

    it("sets isMonthly for monthly PayPal plan", function () {
      const user = createUser({
        subscription: {},
        paypal: {
          status: "ACTIVE",
          plan_id: testPlans.monthly_4,
          quantity: "1",
          billing_info: {
            next_billing_time: new Date(Date.now() + 86400000).toISOString(),
          },
        },
      });
      extend(user);
      expect(user.isMonthly).toBe(true);
      expect(user.pretty.interval).toEqual("month");
    });

    it("sets yearly interval for yearly PayPal plan", function () {
      const user = createUser({
        subscription: {},
        paypal: {
          status: "ACTIVE",
          plan_id: testPlans.yearly_44,
          quantity: "1",
          billing_info: {
            next_billing_time: new Date(Date.now() + 86400000).toISOString(),
          },
        },
      });
      extend(user);
      expect(user.isMonthly).toBe(false);
      expect(user.pretty.interval).toEqual("year");
    });
  });

  it("returns the modified user object", function () {
    const user = createUser();
    const result = extend(user);
    expect(result).toBe(user);
  });

  describe("showPaymentMethodsLink", function () {
    it("is false with no Stripe or PayPal subscription", function () {
      const user = createUser({ subscription: {}, paypal: {} });
      extend(user);
      expect(user.showPaymentMethodsLink).toBe(false);
    });

    it("is true for a Stripe subscription with a status", function () {
      const user = createUser({
        subscription: { status: "active", customer: "cus_123" },
        paypal: {},
      });
      extend(user);
      expect(user.showPaymentMethodsLink).toBe(true);
    });

    it("is true for an active PayPal subscription, even though subscription.status is unset", function () {
      const originalPlan = process.env.BLOT_PAYPAL_YEARLY_44;
      process.env.BLOT_PAYPAL_YEARLY_44 = "P-TEST-YEARLY-44";

      const user = createUser({
        subscription: {},
        paypal: {
          status: "ACTIVE",
          plan_id: "P-TEST-YEARLY-44",
          quantity: "1",
          billing_info: {
            next_billing_time: new Date(Date.now() + 86400000).toISOString(),
          },
        },
      });
      extend(user);
      expect(user.showPaymentMethodsLink).toBe(true);

      if (originalPlan === undefined) delete process.env.BLOT_PAYPAL_YEARLY_44;
      else process.env.BLOT_PAYPAL_YEARLY_44 = originalPlan;
    });
  });

  describe("payment methods", function () {
    function monthsFromNow(months) {
      // From the 1st: on the 31st, setMonth would overflow into the next month
      const now = new Date();
      const date = new Date(now.getFullYear(), now.getMonth() + months, 1);
      return { exp_month: date.getMonth() + 1, exp_year: date.getFullYear() };
    }

    it("flags an expired card and sets hasExpiredPaymentMethod", function () {
      const user = createUser({
        paymentMethods: [
          Object.assign(
            { id: "pm_1", brand: "visa", last4: "4242", isDefault: true },
            monthsFromNow(-1)
          ),
        ],
      });
      extend(user);
      expect(user.paymentMethods[0].isExpired).toBe(true);
      expect(user.paymentMethods[0].isExpiringSoon).toBe(false);
      expect(user.hasExpiredPaymentMethod).toBe(true);
      expect(user.hasExpiringSoonPaymentMethod).toBeUndefined();
    });

    it("flags a card expiring soon and sets hasExpiringSoonPaymentMethod", function () {
      const user = createUser({
        paymentMethods: [
          Object.assign(
            { id: "pm_1", brand: "visa", last4: "4242", isDefault: true },
            monthsFromNow(1)
          ),
        ],
      });
      extend(user);
      expect(user.paymentMethods[0].isExpired).toBe(false);
      expect(user.paymentMethods[0].isExpiringSoon).toBe(true);
      expect(user.hasExpiringSoonPaymentMethod).toBe(true);
      expect(user.hasExpiredPaymentMethod).toBeUndefined();
    });

    it("does not flag a card with plenty of time left", function () {
      const user = createUser({
        paymentMethods: [
          Object.assign(
            { id: "pm_1", brand: "visa", last4: "4242", isDefault: true },
            monthsFromNow(12)
          ),
        ],
      });
      extend(user);
      expect(user.paymentMethods[0].isExpired).toBe(false);
      expect(user.paymentMethods[0].isExpiringSoon).toBe(false);
      expect(user.hasExpiredPaymentMethod).toBeUndefined();
      expect(user.hasExpiringSoonPaymentMethod).toBeUndefined();
    });
  });
});
