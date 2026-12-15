const RestartPaypal = require("dashboard/account/restart-paypal");
const paypal = require("dashboard/webhooks/paypal_webhook");
const User = require("models/user");
const plans = require("models/plans");
const config = require("config");

const DAY_MS = 24 * 60 * 60 * 1000;

function handler(path) {
  const layer = RestartPaypal.stack.find(
    (layer) => layer.route && layer.route.path === path
  );
  return layer.route.stack[0].handle;
}

// Runs /approved for the user with PayPal's answer for the subscription.
// Resolves to { url, message } from res.message, or { err } from next.
function approve(user, subscriptionID) {
  return new Promise((resolve) => {
    const req = { user, query: { subscriptionID } };
    const res = {
      message: (url, message) => resolve({ url, message }),
      redirect: (url) => resolve({ url }),
    };
    handler("/approved")(req, res, (err) => resolve({ err }));
  });
}

describe("restarting a PayPal subscription", function () {
  const ENV = "BLOT_PAYPAL_MONTHLY_6";
  let saved, apiBase, planID;

  beforeEach(function () {
    saved = process.env[ENV];
    process.env[ENV] = "P-RESTART-6";
    apiBase = config.paypal.api_base;
    config.paypal.api_base = "https://api.sandbox.paypal.com";
    planID = plans.current("month", "usd").paypal[0];

    spyOn(User, "set").and.returnValue(Promise.resolve({}));
    spyOn(paypal, "updateSubscription").and.returnValue(Promise.resolve());
    spyOn(console, "error");
  });

  afterEach(function () {
    if (saved === undefined) delete process.env[ENV];
    else process.env[ENV] = saved;
    config.paypal.api_base = apiBase;
  });

  function paypalAnswers(subscription) {
    spyOn(global, "fetch").and.callFake(async () => ({
      status: 200,
      text: async () => JSON.stringify(subscription),
    }));
  }

  const user = () => ({
    uid: "uid",
    blogs: ["blog_1"],
    paypalCanRestart: true,
    paypal: { id: "I-OLD", status: "CANCELLED", plan_id: planID },
  });

  describe("the new subscription's start", function () {
    it("waits for the old one's paid period to end", function () {
      const now = Date.now();
      const end = now + 10 * DAY_MS;
      const old = {
        paypal: { billing_info: { next_billing_time: new Date(end) } },
      };
      expect(RestartPaypal.startFor(old, now)).toBe(end);
    });

    it("is now once the paid period has ended, or is about to", function () {
      const now = Date.now();
      for (const end of [now - DAY_MS, now + 60 * 1000]) {
        const old = {
          paypal: { billing_info: { next_billing_time: new Date(end) } },
        };
        expect(RestartPaypal.startFor(old, now)).toBe(null);
      }
    });
  });

  describe("the new subscription's plan", function () {
    it("keeps the old plan when Blot still sells it", function () {
      expect(RestartPaypal.planFor(user())).toBe(planID);
    });

    it("moves a plan Blot no longer sells to the current one", function () {
      const old = user();
      old.paypal.plan_id = "P-RETIRED";
      expect(RestartPaypal.planFor(old)).toBe(planID);
    });
  });

  it("links an approved subscription to the account", async function () {
    const subscription = { id: "I-NEW", status: "ACTIVE", plan_id: planID };
    paypalAnswers(subscription);

    const result = await approve(user(), "I-NEW");

    expect(User.set).toHaveBeenCalledWith("uid", { paypal: subscription });
    expect(paypal.updateSubscription).toHaveBeenCalledWith("I-NEW");
    expect(result.url).toBe("/sites/account");
  });

  it("refuses a subscription that isn't live", async function () {
    paypalAnswers({ id: "I-NEW", status: "CANCELLED", plan_id: planID });

    const result = await approve(user(), "I-NEW");

    expect(User.set).not.toHaveBeenCalled();
    expect(result.message instanceof Error).toBe(true);
  });

  it("refuses a subscription on a plan Blot doesn't sell", async function () {
    paypalAnswers({ id: "I-NEW", status: "ACTIVE", plan_id: "P-OTHER" });

    const result = await approve(user(), "I-NEW");

    expect(User.set).not.toHaveBeenCalled();
    expect(result.message instanceof Error).toBe(true);
  });

  it("refuses a subscription another account has", async function () {
    paypalAnswers({ id: "I-NEW", status: "ACTIVE", plan_id: planID });
    const conflict = new Error("This subscription is in use.");
    conflict.code = "EEXISTS";
    User.set.and.returnValue(Promise.reject(conflict));

    const result = await approve(user(), "I-NEW");

    expect(paypal.updateSubscription).not.toHaveBeenCalled();
    expect(result.message.message).toMatch(/another account/);
  });

  describe("who can restart on PayPal", function () {
    const extended = (fields) =>
      User.extend(Object.assign({ blogs: [] }, fields));

    it("a PayPal customer who cancelled", function () {
      const customer = extended({
        subscription: {},
        paypal: { id: "I-OLD", status: "CANCELLED" },
      });
      expect(customer.paypalCanRestart).toBe(true);
    });

    it("not a PayPal customer still paying", function () {
      const customer = extended({
        subscription: {},
        paypal: { id: "I-OLD", status: "ACTIVE" },
      });
      expect(customer.paypalCanRestart).toBeUndefined();
    });

    it("not a Stripe customer with an old PayPal subscription", function () {
      const customer = extended({
        subscription: { customer: "cus_1", status: "active" },
        paypal: { id: "I-OLD", status: "CANCELLED" },
      });
      expect(customer.paypalCanRestart).toBeUndefined();
    });
  });
});
