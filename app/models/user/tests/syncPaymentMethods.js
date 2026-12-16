const syncPaymentMethods = require("../syncPaymentMethods");
const User = require("../index");

// A fake Stripe client. Specs override customers.retrieveSubscription and
// customers.listCards, named for what they fake: the subscription is read
// with subscriptions.retrieve and the legacy cards with customers.listSources.
function baseStripeClient(overrides) {
  const customers = Object.assign(
    {
      retrieveSubscription: jasmine
        .createSpy("retrieveSubscription")
        .and.callFake(function (customerId, subscriptionId) {
          return Promise.resolve({
            id: subscriptionId,
            default_payment_method: null,
          });
        }),
      listCards: jasmine
        .createSpy("listCards")
        .and.callFake(function (customerId, params) {
          return Promise.resolve({ data: [] });
        }),
    },
    (overrides && overrides.customers) || {}
  );

  return {
    customers: Object.assign({}, customers, {
      listSources: function (customerId, params) {
        expect(params.object).toBe("card");
        return customers.listCards(customerId, params);
      },
    }),
    subscriptions: {
      retrieve: async function (subscriptionId) {
        const subscription = await customers.retrieveSubscription(
          "cus_123",
          subscriptionId
        );
        return Object.assign({ customer: "cus_123" }, subscription);
      },
    },
    paymentMethods: (overrides && overrides.paymentMethods) || {
      list: jasmine.createSpy("list").and.callFake(function (params) {
        return Promise.resolve({ data: [] });
      }),
    },
  };
}

describe("user syncPaymentMethods", function () {
  global.test.user();

  afterEach(function () {
    syncPaymentMethods._resetStripeClient();
  });

  it("returns an empty list and does not call Stripe for a user without a Stripe customer", async function () {
    const paymentMethods = await syncPaymentMethods(this.user);
    expect(paymentMethods).toEqual([]);
  });

  describe("with a Stripe customer", function () {
    beforeEach(async function () {
      const test = this;

      await User.set(this.user.uid, {
        subscription: { id: "sub_123", customer: "cus_123" },
      });

      test.user = await User.getById(test.user.uid);
    });

    it("caches payment methods from Stripe, marking the customer's default", async function () {
      const stripeClient = baseStripeClient({
        customers: {
          retrieve: jasmine
            .createSpy("retrieve")
            .and.callFake(function (customerId) {
              return Promise.resolve({
                id: customerId,
                invoice_settings: { default_payment_method: "pm_2" },
                default_source: null,
              });
            }),
        },
        paymentMethods: {
          list: jasmine.createSpy("list").and.callFake(function (params) {
            return Promise.resolve({
              data: [
                {
                  id: "pm_1",
                  card: {
                    brand: "visa",
                    last4: "4242",
                    exp_month: 1,
                    exp_year: 2030,
                  },
                },
                {
                  id: "pm_2",
                  card: {
                    brand: "mastercard",
                    last4: "4444",
                    exp_month: 6,
                    exp_year: 2031,
                  },
                },
              ],
              has_more: false,
            });
          }),
        },
      });

      syncPaymentMethods._setStripeClient(stripeClient);

      const test = this;

      const paymentMethods = await syncPaymentMethods(this.user);

      expect(paymentMethods.length).toBe(2);
      expect(paymentMethods[0]).toEqual(
        jasmine.objectContaining({
          id: "pm_1",
          brand: "visa",
          isDefault: false,
        })
      );
      expect(paymentMethods[1]).toEqual(
        jasmine.objectContaining({
          id: "pm_2",
          brand: "mastercard",
          isDefault: true,
        })
      );

      const user = await User.getById(test.user.uid);
      expect(user.paymentMethods.length).toBe(2);
    });

    it("prefers the subscription-level default over the customer-level default", async function () {
      const stripeClient = baseStripeClient({
        customers: {
          retrieve: jasmine
            .createSpy("retrieve")
            .and.callFake(function (customerId) {
              return Promise.resolve({
                id: customerId,
                invoice_settings: { default_payment_method: "pm_1" },
                default_source: null,
              });
            }),
          retrieveSubscription: jasmine
            .createSpy("retrieveSubscription")
            .and.callFake(function (customerId, subscriptionId) {
              return Promise.resolve({
                id: subscriptionId,
                default_payment_method: "pm_2",
              });
            }),
        },
        paymentMethods: {
          list: jasmine.createSpy("list").and.callFake(function (params) {
            return Promise.resolve({
              data: [
                {
                  id: "pm_1",
                  card: {
                    brand: "visa",
                    last4: "1111",
                    exp_month: 1,
                    exp_year: 2030,
                  },
                },
                {
                  id: "pm_2",
                  card: {
                    brand: "visa",
                    last4: "2222",
                    exp_month: 1,
                    exp_year: 2030,
                  },
                },
              ],
              has_more: false,
            });
          }),
        },
      });

      syncPaymentMethods._setStripeClient(stripeClient);

      const paymentMethods = await syncPaymentMethods(this.user);

      expect(
        paymentMethods.find(function (pm) {
          return pm.id === "pm_1";
        }).isDefault
      ).toBe(false);
      expect(
        paymentMethods.find(function (pm) {
          return pm.id === "pm_2";
        }).isDefault
      ).toBe(true);
    });

    it("treats a missing subscription as having no override, falling back to the customer default", async function () {
      const stripeClient = baseStripeClient({
        customers: {
          retrieve: jasmine
            .createSpy("retrieve")
            .and.callFake(function (customerId) {
              return Promise.resolve({
                id: customerId,
                invoice_settings: { default_payment_method: "pm_1" },
                default_source: null,
              });
            }),
          retrieveSubscription: jasmine
            .createSpy("retrieveSubscription")
            .and.callFake(function (customerId, subscriptionId) {
              const notFound = new Error("No such subscription");
              notFound.code = "resource_missing";
              return Promise.reject(notFound);
            }),
        },
        paymentMethods: {
          list: jasmine.createSpy("list").and.callFake(function (params) {
            return Promise.resolve({
              data: [
                {
                  id: "pm_1",
                  card: {
                    brand: "visa",
                    last4: "1111",
                    exp_month: 1,
                    exp_year: 2030,
                  },
                },
              ],
              has_more: false,
            });
          }),
        },
      });

      syncPaymentMethods._setStripeClient(stripeClient);

      const paymentMethods = await syncPaymentMethods(this.user);
      expect(paymentMethods[0].isDefault).toBe(true);
    });

    it("propagates a non-resource_missing error from the subscription fetch instead of silently falling back", async function () {
      const stripeClient = baseStripeClient({
        customers: {
          retrieve: jasmine
            .createSpy("retrieve")
            .and.callFake(function (customerId) {
              return Promise.resolve({
                id: customerId,
                invoice_settings: {},
                default_source: null,
              });
            }),
          retrieveSubscription: jasmine
            .createSpy("retrieveSubscription")
            .and.callFake(function (customerId, subscriptionId) {
              return Promise.reject(
                new Error("Stripe is temporarily unavailable")
              );
            }),
        },
      });

      syncPaymentMethods._setStripeClient(stripeClient);

      try {
        await syncPaymentMethods(this.user);
        fail("expected rejection");
      } catch (err) {
        expect(err).toBeTruthy();
      }
    });

    it("honors a subscription-level legacy default_source over the customer's default", async function () {
      const stripeClient = baseStripeClient({
        customers: {
          retrieve: jasmine
            .createSpy("retrieve")
            .and.callFake(function (customerId) {
              return Promise.resolve({
                id: customerId,
                invoice_settings: {},
                default_source: "card_customer_default",
              });
            }),
          retrieveSubscription: jasmine
            .createSpy("retrieveSubscription")
            .and.callFake(function (customerId, subscriptionId) {
              return Promise.resolve({
                id: subscriptionId,
                default_payment_method: null,
                default_source: "card_subscription_default",
              });
            }),
          listCards: jasmine
            .createSpy("listCards")
            .and.callFake(function (customerId, params) {
              return Promise.resolve({
                data: [
                  {
                    id: "card_customer_default",
                    brand: "Visa",
                    last4: "1111",
                    exp_month: 1,
                    exp_year: 2030,
                  },
                  {
                    id: "card_subscription_default",
                    brand: "Visa",
                    last4: "2222",
                    exp_month: 1,
                    exp_year: 2030,
                  },
                ],
              });
            }),
        },
      });

      syncPaymentMethods._setStripeClient(stripeClient);

      const paymentMethods = await syncPaymentMethods(this.user);

      expect(
        paymentMethods.find(function (pm) {
          return pm.id === "card_subscription_default";
        }).isDefault
      ).toBe(true);
      expect(
        paymentMethods.find(function (pm) {
          return pm.id === "card_customer_default";
        }).isDefault
      ).toBe(false);
    });

    it("follows has_more to fetch every page of legacy cards", async function () {
      const pageOne = {
        data: [
          {
            id: "card_1",
            brand: "Visa",
            last4: "1111",
            exp_month: 1,
            exp_year: 2030,
          },
        ],
        has_more: true,
      };
      const pageTwo = {
        data: [
          {
            id: "card_2",
            brand: "Visa",
            last4: "2222",
            exp_month: 1,
            exp_year: 2030,
          },
        ],
        has_more: false,
      };

      const stripeClient = baseStripeClient({
        customers: {
          retrieve: jasmine
            .createSpy("retrieve")
            .and.callFake(function (customerId) {
              return Promise.resolve({
                id: customerId,
                invoice_settings: {},
                default_source: null,
              });
            }),
          listCards: jasmine
            .createSpy("listCards")
            .and.callFake(function (customerId, params) {
              if (params.starting_after === "card_1")
                return Promise.resolve(pageTwo);
              return Promise.resolve(pageOne);
            }),
        },
      });

      syncPaymentMethods._setStripeClient(stripeClient);

      const paymentMethods = await syncPaymentMethods(this.user);

      expect(paymentMethods.length).toBe(2);
      expect(
        paymentMethods.map(function (pm) {
          return pm.id;
        })
      ).toEqual(["card_1", "card_2"]);
    });

    it("follows has_more to fetch every page of payment methods", async function () {
      const pageOne = {
        data: [
          {
            id: "pm_1",
            card: {
              brand: "visa",
              last4: "1111",
              exp_month: 1,
              exp_year: 2030,
            },
          },
        ],
        has_more: true,
      };
      const pageTwo = {
        data: [
          {
            id: "pm_2",
            card: {
              brand: "visa",
              last4: "2222",
              exp_month: 1,
              exp_year: 2030,
            },
          },
        ],
        has_more: false,
      };

      const stripeClient = baseStripeClient({
        customers: {
          retrieve: jasmine
            .createSpy("retrieve")
            .and.callFake(function (customerId) {
              return Promise.resolve({
                id: customerId,
                invoice_settings: {},
                default_source: null,
              });
            }),
        },
        paymentMethods: {
          list: jasmine.createSpy("list").and.callFake(function (params) {
            if (params.starting_after === "pm_1")
              return Promise.resolve(pageTwo);
            return Promise.resolve(pageOne);
          }),
        },
      });

      syncPaymentMethods._setStripeClient(stripeClient);

      const paymentMethods = await syncPaymentMethods(this.user);

      expect(paymentMethods.length).toBe(2);
      expect(
        paymentMethods.map(function (pm) {
          return pm.id;
        })
      ).toEqual(["pm_1", "pm_2"]);
    });

    it("includes every legacy card, marking only the default source as default", async function () {
      const stripeClient = baseStripeClient({
        customers: {
          retrieve: jasmine
            .createSpy("retrieve")
            .and.callFake(function (customerId) {
              return Promise.resolve({
                id: customerId,
                invoice_settings: {},
                default_source: "card_legacy1",
              });
            }),
          listCards: jasmine
            .createSpy("listCards")
            .and.callFake(function (customerId, params) {
              return Promise.resolve({
                data: [
                  {
                    id: "card_legacy1",
                    brand: "Visa",
                    last4: "1881",
                    exp_month: 3,
                    exp_year: 2029,
                  },
                  {
                    id: "card_legacy2",
                    brand: "MasterCard",
                    last4: "9001",
                    exp_month: 4,
                    exp_year: 2029,
                  },
                ],
              });
            }),
        },
      });

      syncPaymentMethods._setStripeClient(stripeClient);

      const paymentMethods = await syncPaymentMethods(this.user);

      expect(paymentMethods.length).toBe(2);
      expect(paymentMethods).toEqual(
        jasmine.arrayContaining([
          jasmine.objectContaining({
            id: "card_legacy1",
            brand: "visa",
            isDefault: true,
            isLegacy: true,
          }),
          jasmine.objectContaining({
            id: "card_legacy2",
            brand: "mastercard",
            isDefault: false,
            isLegacy: true,
          }),
        ])
      );
    });
  });
});
