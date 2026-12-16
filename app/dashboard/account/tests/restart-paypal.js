const RestartPaypal = require("../restart-paypal");
const paypal = require("../../webhooks/paypal_webhook");
const User = require("../../../models/user");
const plans = require("../../../models/plans");
const config = require("../../../config");
const email = require("../../../helper/email");

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = () => new Date().toISOString();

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
  const LEGACY = "BLOT_PAYPAL_MONTHLY_4";
  let saved, savedLegacy, apiBase, planID;

  beforeEach(function () {
    saved = process.env[ENV];
    savedLegacy = process.env[LEGACY];
    process.env[ENV] = "P-RESTART-6";
    process.env[LEGACY] = "P-LEGACY-4";
    apiBase = config.paypal.api_base;
    config.paypal.api_base = "https://api.sandbox.paypal.com";
    planID = plans.current("month", "usd").paypal[0];

    spyOn(User, "set").and.returnValue(Promise.resolve({}));
    spyOn(paypal, "updateSubscription").and.returnValue(Promise.resolve());
    spyOn(console, "error");
    spyOn(email, "PAYPAL_RESTART").and.returnValue(Promise.resolve());
  });

  afterEach(function () {
    if (saved === undefined) delete process.env[ENV];
    else process.env[ENV] = saved;
    if (savedLegacy === undefined) delete process.env[LEGACY];
    else process.env[LEGACY] = savedLegacy;
    config.paypal.api_base = apiBase;
  });

  // PayPal answers a lookup with the subscription and a cancel with 204
  function paypalAnswers(subscription) {
    spyOn(global, "fetch").and.callFake(async (url, options) =>
      options.method === "POST"
        ? { status: 204, text: async () => "" }
        : { status: 200, text: async () => JSON.stringify(subscription) }
    );
  }

  function cancelled() {
    return global.fetch.calls
      .allArgs()
      .filter(([url, options]) => options.method === "POST")
      .map(([url]) => url);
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
      const old = user();
      old.paypal.plan_id = "P-LEGACY-4";
      expect(RestartPaypal.planFor(old)).toBe("P-LEGACY-4");
    });

    it("moves a plan Blot no longer sells to the current one", function () {
      const old = user();
      old.paypal.plan_id = "P-RETIRED";
      expect(RestartPaypal.planFor(old)).toBe(planID);
    });
  });

  it("links an approved subscription to the account", async function () {
    const subscription = {
      id: "I-NEW",
      status: "ACTIVE",
      plan_id: planID,
      custom_id: "uid",
      quantity: "1",
      start_time: NOW(),
    };
    paypalAnswers(subscription);

    const result = await approve(user(), "I-NEW");

    expect(User.set).toHaveBeenCalledWith("uid", {
      paypal: subscription,
      paypalPrevious: ["I-OLD"],
    });
    expect(paypal.updateSubscription).toHaveBeenCalledWith("I-NEW");
    expect(email.PAYPAL_RESTART).toHaveBeenCalledWith("uid");
    expect(result.url).toBe("/sites/account");
  });

  it("refuses a subscription that isn't live", async function () {
    paypalAnswers({
      id: "I-NEW",
      status: "CANCELLED",
      plan_id: planID,
      custom_id: "uid",
      quantity: "1",
      start_time: NOW(),
    });

    const result = await approve(user(), "I-NEW");

    expect(User.set).not.toHaveBeenCalled();
    expect(result.message instanceof Error).toBe(true);
  });

  it("refuses a subscription on a plan Blot doesn't sell", async function () {
    paypalAnswers({
      id: "I-NEW",
      status: "ACTIVE",
      plan_id: "P-OTHER",
      custom_id: "uid",
    });

    const result = await approve(user(), "I-NEW");

    expect(User.set).not.toHaveBeenCalled();
    expect(result.message instanceof Error).toBe(true);
  });

  it("refuses a subscription another account's page created", async function () {
    paypalAnswers({
      id: "I-NEW",
      status: "ACTIVE",
      plan_id: planID,
      custom_id: "someone-else",
    });

    const result = await approve(user(), "I-NEW");

    expect(User.set).not.toHaveBeenCalled();
    expect(cancelled()).toEqual([]);
    expect(result.message instanceof Error).toBe(true);
  });

  it("cancels a second subscription once the first is linked", async function () {
    paypalAnswers({
      id: "I-NEW2",
      status: "ACTIVE",
      plan_id: planID,
      custom_id: "uid",
      quantity: "1",
      start_time: NOW(),
    });
    const restarted = user();
    restarted.paypalCanRestart = false;
    restarted.paypal = { id: "I-NEW1", status: "ACTIVE", plan_id: planID };

    const result = await approve(restarted, "I-NEW2");

    expect(User.set).not.toHaveBeenCalled();
    expect(cancelled()).toEqual([
      "https://api.sandbox.paypal.com/v1/billing/subscriptions/I-NEW2/cancel",
    ]);
    expect(result.message instanceof Error).toBe(true);
  });

  it("leaves a subscription already linked alone", async function () {
    paypalAnswers({
      id: "I-NEW",
      status: "ACTIVE",
      plan_id: planID,
      custom_id: "uid",
      quantity: "1",
      start_time: NOW(),
    });
    const restarted = user();
    restarted.paypalCanRestart = false;
    restarted.paypal = { id: "I-NEW", status: "ACTIVE", plan_id: planID };

    const result = await approve(restarted, "I-NEW");

    expect(User.set).not.toHaveBeenCalled();
    expect(cancelled()).toEqual([]);
    expect(result.url).toBe("/sites/account");
    expect(result.message).toBe("Restarted your subscription");
  });

  it("cancels a subscription it couldn't save", async function () {
    paypalAnswers({
      id: "I-NEW",
      status: "ACTIVE",
      plan_id: planID,
      custom_id: "uid",
      quantity: "1",
      start_time: NOW(),
    });
    const conflict = new Error("This subscription is in use.");
    conflict.code = "EEXISTS";
    User.set.and.returnValue(Promise.reject(conflict));

    const result = await approve(user(), "I-NEW");

    expect(paypal.updateSubscription).not.toHaveBeenCalled();
    expect(cancelled().length).toBe(1);
    expect(result.err).toBe(conflict);
  });

  it("cancels a subscription for fewer sites than the account has", async function () {
    paypalAnswers({
      id: "I-NEW",
      status: "ACTIVE",
      plan_id: planID,
      custom_id: "uid",
      quantity: "1",
      start_time: NOW(),
    });
    const several = user();
    several.blogs = ["blog_1", "blog_2"];

    const result = await approve(several, "I-NEW");

    expect(User.set).not.toHaveBeenCalled();
    expect(cancelled().length).toBe(1);
    expect(result.message instanceof Error).toBe(true);
  });

  it("cancels a subscription moved to start after the paid period", async function () {
    paypalAnswers({
      id: "I-NEW",
      status: "ACTIVE",
      plan_id: planID,
      custom_id: "uid",
      quantity: "1",
      start_time: new Date(Date.now() + 30 * DAY_MS).toISOString(),
    });
    const inPeriod = user();
    inPeriod.paypal.billing_info = {
      last_payment: { time: new Date(Date.now() - 20 * DAY_MS).toISOString() },
      next_billing_time: new Date(Date.now() + 10 * DAY_MS).toISOString(),
    };

    const result = await approve(inPeriod, "I-NEW");

    expect(User.set).not.toHaveBeenCalled();
    expect(cancelled().length).toBe(1);
    expect(result.message instanceof Error).toBe(true);
  });

  describe("a restarted subscription that hasn't started", function () {
    const lifecycle = require("../../../models/user/subscriptionLifecycle");
    const start = () => new Date(Date.now() + 10 * DAY_MS).toISOString();

    it("is paid up to its start once cancelled", function () {
      const starts = start();
      const restarted = {
        id: "I-NEW",
        status: "CANCELLED",
        start_time: starts,
        status_update_time: new Date().toISOString(),
      };
      expect(lifecycle.paypalPeriodEndAtMs(restarted)).toBe(Date.parse(starts));
      expect(lifecycle.shouldDisableFromPaypalSubscription(restarted)).toBe(
        false
      );
    });

    it("stays paid up to its start once that date has passed", function () {
      const started = new Date(Date.now() - 2 * DAY_MS).toISOString();
      const restarted = {
        id: "I-NEW",
        status: "CANCELLED",
        start_time: started,
        status_update_time: new Date(Date.now() - 9 * DAY_MS).toISOString(),
      };
      expect(lifecycle.paypalPeriodEndAtMs(restarted)).toBe(
        Date.parse(started)
      );
    });

    it("isn't in its first period", function () {
      const restarted = {
        paypal: { id: "I-NEW", status: "CANCELLED", start_time: start() },
      };
      expect(lifecycle.isFirstPeriod(restarted)).toBe(false);
    });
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
