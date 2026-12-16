const Subscription = require("../subscription");
const paypal = require("../../webhooks/paypal_webhook");
const User = require("../../../models/user");
const email = require("../../../helper/email");
const config = require("../../../config");
const stripe = require("../../../helper/stripe");

// The POST handlers of /cancel, in order
function postHandlers() {
  const layer = Subscription.stack.find(
    (layer) => layer.route && layer.route.path === "/cancel"
  );
  return layer.route.stack
    .filter((layer) => layer.method === "post")
    .map((layer) => layer.handle);
}

function post(user) {
  const req = { user, baseUrl: "/account/subscription" };
  return new Promise((resolve) => {
    const res = { message: () => resolve({}) };
    const handlers = postHandlers();
    const run = (i) => {
      if (i === handlers.length - 1) return handlers[i](req, res);
      handlers[i](req, res, (err) => (err ? resolve({ err }) : run(i + 1)));
    };
    run(0);
  });
}

describe("dashboard subscription cancel", function () {
  const paypalDefaults = {
    client_id: config.paypal.client_id,
    secret: config.paypal.secret,
    api_base: config.paypal.api_base,
  };

  beforeEach(function () {
    config.paypal.client_id = "client";
    config.paypal.secret = "secret";
    config.paypal.api_base = "https://api.sandbox.paypal.com";
    spyOn(email, "CANCELLED");
    spyOn(email, "CANCELLED_FIRST_PERIOD");
    spyOn(paypal, "updateSubscription").and.returnValue(Promise.resolve());
    spyOn(global, "fetch").and.returnValue(Promise.resolve({ status: 204 }));
  });

  afterEach(function () {
    Object.assign(config.paypal, paypalDefaults);
    stripe._set({ client: null });
  });

  // Stripe's subscriptions resource, answering updates with the subscription,
  // for a subscription with no open invoices
  function fakeSubscriptions(subscription) {
    const subscriptions = {
      update: jasmine
        .createSpy("subscriptions.update")
        .and.callFake(async () => subscription),
    };
    const invoices = {
      list: jasmine
        .createSpy("invoices.list")
        .and.returnValue(Promise.resolve({ data: [] })),
    };
    stripe._set({ client: { subscriptions, invoices } });
    return subscriptions;
  }

  const paypalUser = (status) => ({
    uid: "uid",
    subscription: {},
    paypal: { id: "I-TEST", status, start_time: "2001-01-01T00:00:00Z" },
  });

  it("cancels a PayPal subscription, then re-fetches it, without emailing itself", async function () {
    const result = await post(paypalUser("ACTIVE"));

    expect(result.err).toBeUndefined();
    const [url, options] = fetch.calls.mostRecent().args;
    expect(url).toBe(
      "https://api.sandbox.paypal.com/v1/billing/subscriptions/I-TEST/cancel"
    );
    expect(options.method).toBe("POST");
    expect(options.headers.Authorization).toBe(
      "Basic " + Buffer.from("client:secret").toString("base64")
    );
    expect(paypal.updateSubscription).toHaveBeenCalledWith("I-TEST");
    expect(email.CANCELLED).not.toHaveBeenCalled();
    expect(email.CANCELLED_FIRST_PERIOD).not.toHaveBeenCalled();
  });

  it("does not call PayPal again when the subscription is already cancelled", async function () {
    const result = await post(paypalUser("CANCELLED"));

    expect(result.err).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    expect(paypal.updateSubscription).not.toHaveBeenCalled();
    expect(email.CANCELLED).not.toHaveBeenCalled();
  });

  it("passes a PayPal API failure on and does not re-fetch", async function () {
    fetch.and.returnValue(Promise.resolve({ status: 422 }));

    const result = await post(paypalUser("ACTIVE"));

    expect(result.err).toEqual(jasmine.any(Error));
    expect(paypal.updateSubscription).not.toHaveBeenCalled();
  });

  it("reconciles by re-fetching when the cancel request fails in transport", async function () {
    fetch.and.returnValue(Promise.reject(new Error("socket hang up")));
    paypal.updateSubscription.and.returnValue(
      Promise.resolve({ status: "CANCELLED" })
    );

    const result = await post(paypalUser("ACTIVE"));

    expect(paypal.updateSubscription).toHaveBeenCalledWith("I-TEST");
    expect(result.err).toBeUndefined();
  });

  it("reconciles after an indeterminate 5xx from PayPal", async function () {
    fetch.and.returnValue(Promise.resolve({ status: 502 }));
    paypal.updateSubscription.and.returnValue(
      Promise.resolve({ status: "CANCELLED" })
    );

    const result = await post(paypalUser("ACTIVE"));

    expect(result.err).toBeUndefined();
  });

  it("still fails when a transport failure left the subscription active", async function () {
    fetch.and.returnValue(Promise.reject(new Error("socket hang up")));
    paypal.updateSubscription.and.returnValue(
      Promise.resolve({ status: "ACTIVE" })
    );

    const result = await post(paypalUser("ACTIVE"));

    expect(result.err).toBeDefined();
  });

  it("still succeeds when the re-fetch fails after PayPal cancelled", async function () {
    spyOn(console, "log");
    paypal.updateSubscription.and.returnValue(
      Promise.reject(new Error("boom"))
    );

    const result = await post(paypalUser("ACTIVE"));

    expect(result.err).toBeUndefined();
    expect(paypal.updateSubscription).toHaveBeenCalledWith("I-TEST");
    expect(console.log).toHaveBeenCalled();
    expect(email.CANCELLED).not.toHaveBeenCalled();
    expect(email.CANCELLED_FIRST_PERIOD).not.toHaveBeenCalled();
  });

  it("sends the Stripe email for a Stripe user with historical cancelled PayPal data", async function () {
    const cancelled = { id: "sub_1", customer: "cus_1" };
    fakeSubscriptions(cancelled);
    spyOn(User, "set").and.callFake(async () => undefined);

    const result = await post({
      uid: "uid",
      subscription: { id: "sub_1", customer: "cus_1", created: 1 },
      paypal: { id: "I-OLD", status: "CANCELLED" },
    });

    expect(result.err).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    expect(paypal.updateSubscription).not.toHaveBeenCalled();
    expect(email.CANCELLED).toHaveBeenCalledWith("uid");
  });

  it("still cancels a Stripe subscription and sends the cancellation email", async function () {
    const cancelled = { id: "sub_1", customer: "cus_1" };
    const subscriptions = fakeSubscriptions(cancelled);
    spyOn(User, "set").and.callFake(async () => undefined);

    const result = await post({
      uid: "uid",
      subscription: { id: "sub_1", customer: "cus_1", created: 1 },
    });

    expect(result.err).toBeUndefined();
    expect(subscriptions.update).toHaveBeenCalledWith("sub_1", {
      cancel_at_period_end: true,
      expand: ["items.data.price.currency_options"],
    });
    expect(User.set).toHaveBeenCalledWith("uid", { subscription: cancelled });
    expect(fetch).not.toHaveBeenCalled();
    expect(paypal.updateSubscription).not.toHaveBeenCalled();
    expect(email.CANCELLED).toHaveBeenCalledWith("uid");
  });

  // Stripe, for a subscription whose renewal is unpaid
  function unpaidStripe(open) {
    const ended = { id: "sub_1", customer: "cus_1", status: "canceled" };
    const calls = [];
    const client = {
      invoices: {
        list: jasmine
          .createSpy("invoices.list")
          .and.returnValue(Promise.resolve({ data: open })),
        voidInvoice: jasmine
          .createSpy("invoices.voidInvoice")
          .and.callFake(async (id) => calls.push("void " + id)),
      },
      subscriptions: {
        update: jasmine.createSpy("subscriptions.update"),
        cancel: jasmine
          .createSpy("subscriptions.cancel")
          .and.callFake(async () => {
            calls.push("cancel");
            return ended;
          }),
      },
    };
    stripe._set({ client });
    return { client, ended, calls };
  }

  function stripeUser(subscription) {
    return {
      uid: "uid",
      subscription: Object.assign(
        { id: "sub_1", customer: "cus_1", created: 1 },
        subscription
      ),
    };
  }

  it("ends a past due renewal now, then voids its invoices", async function () {
    const { client, ended, calls } = unpaidStripe([
      { id: "in_1", billing_reason: "subscription_cycle" },
      { id: "in_2", billing_reason: "subscription_update" },
    ]);
    spyOn(User, "set").and.returnValue(Promise.resolve());

    const result = await post(stripeUser({ status: "past_due" }));

    expect(result.err).toBeUndefined();
    expect(client.invoices.list).toHaveBeenCalledWith({
      subscription: "sub_1",
      status: "open",
      limit: 100,
      expand: ["data.payments"],
    });
    expect(client.subscriptions.cancel).toHaveBeenCalledWith("sub_1", {
      prorate: false,
      invoice_now: false,
      expand: ["items.data.price.currency_options"],
    });
    expect(calls).toEqual(["cancel", "void in_1", "void in_2"]);
    expect(client.subscriptions.update).not.toHaveBeenCalled();
    expect(User.set).toHaveBeenCalledWith("uid", { subscription: ended });
    // The webhook's deleted event closes the account and emails, once
    expect(email.CANCELLED).not.toHaveBeenCalled();
  });

  it("ends an emailed renewal not yet due the same way", async function () {
    const { client } = unpaidStripe([
      { id: "in_1", billing_reason: "subscription_cycle" },
    ]);
    spyOn(User, "set").and.returnValue(Promise.resolve());

    await post(stripeUser({ status: "active" }));

    expect(client.subscriptions.cancel).toHaveBeenCalled();
    expect(client.subscriptions.update).not.toHaveBeenCalled();
  });

  it("runs a renewal being paid to its end and leaves its invoice", async function () {
    // An Indian card's renewal waits a day in processing, the invoice open
    const { client } = unpaidStripe([
      {
        id: "in_1",
        status: "open",
        billing_reason: "subscription_cycle",
        payments: {
          data: [
            {
              is_default: true,
              payment: { payment_intent: { id: "pi_1", status: "processing" } },
            },
          ],
        },
      },
    ]);
    client.subscriptions.update.and.returnValue(
      Promise.resolve({ id: "sub_1", customer: "cus_1" })
    );
    spyOn(User, "set").and.returnValue(Promise.resolve());

    await post(stripeUser({ status: "active" }));

    expect(client.subscriptions.cancel).not.toHaveBeenCalled();
    expect(client.invoices.voidInvoice).not.toHaveBeenCalled();
    expect(client.subscriptions.update).toHaveBeenCalled();
  });

  it("runs a paid period to its end despite another open invoice", async function () {
    const { client } = unpaidStripe([
      { id: "in_1", billing_reason: "subscription_update" },
    ]);
    client.subscriptions.update.and.returnValue(
      Promise.resolve({ id: "sub_1", customer: "cus_1" })
    );
    spyOn(User, "set").and.returnValue(Promise.resolve());

    await post(stripeUser({ status: "active" }));

    expect(client.subscriptions.cancel).not.toHaveBeenCalled();
    expect(client.subscriptions.update).toHaveBeenCalled();
    expect(email.CANCELLED).toHaveBeenCalledWith("uid");
  });

  describe("restart guard", function () {
    function guard(user) {
      const layer = Subscription.stack.find(
        (layer) => layer.route && layer.route.path === "/restart/pay"
      );
      const handle = layer.route.stack[0].handle;
      return new Promise((resolve) => {
        handle(
          { user },
          { redirect: (location) => resolve({ redirected: location }) },
          () => resolve({ allowed: true })
        );
      });
    }

    it("allows restart for a cancelled Stripe user with PayPal history", async function () {
      const result = await guard({
        isSubscribed: false,
        subscription: { customer: "cus_1" },
        paypal: { id: "I-OLD", status: "CANCELLED" },
      });
      expect(result.allowed).toBe(true);
    });

    it("redirects a PayPal-only user", async function () {
      const result = await guard({
        isSubscribed: false,
        subscription: {},
        paypal: { id: "I-TEST", status: "CANCELLED" },
      });
      expect(result.redirected).toBe("/account/subscription");
    });

    it("redirects a subscribed user", async function () {
      const result = await guard({
        isSubscribed: true,
        subscription: { customer: "cus_1" },
      });
      expect(result.redirected).toBe("/account/subscription");
    });
  });
});
