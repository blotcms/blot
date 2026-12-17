const User = require("../../models/user");
const config = require("../../config");
const stripe = require("../webhooks/stripe_webhook");
const paypal = require("../webhooks/paypal_webhook");
const email = require("../../helper/email");
const client = require("../../models/client");

function route(router) {
  const layers = router.stack.find((layer) => layer.route).route.stack;
  return layers[layers.length - 1].handle;
}
function response() {
  let code, complete;
  const done = new Promise((resolve) => {
    complete = resolve;
  });
  return {
    done,
    get code() {
      return code;
    },
    sendStatus(value) {
      code = value;
      complete(value);
    },
    status(value) {
      code = value;
      return this;
    },
    send() {
      complete(code);
    },
  };
}

describe("payment webhook delivery reliability", function () {
  let stripeSecret, paypalID, stripeClient;
  const user = {
    uid: "test-user",
    blogs: [],
    isDisabled: false,
    subscription: { status: "active" },
  };
  const event = {
    type: "customer.subscription.updated",
    data: {
      object: { id: "sub_test", customer: "cus_test" },
    },
  };
  const paypalEvent = {
    event_type: "BILLING.SUBSCRIPTION.UPDATED",
    resource: { id: "I-TEST" },
  };
  beforeEach(function () {
    stripeSecret = config.stripe.webhook_secret;
    paypalID = config.paypal.webhook_id;
    config.stripe.webhook_secret = "";
    config.paypal.webhook_id = "";
    spyOn(console, "warn");
    spyOn(console, "error");
    spyOn(console, "log");
    spyOn(User, "getByCustomerId").and.callFake(async () => user);
    spyOn(User, "getByPayPalSubscriptionId").and.callFake(async () => user);
    spyOn(User, "set").and.callFake(async () => undefined);
    spyOn(User, "enable").and.callFake((user, updates) =>
      User.set(user.uid, updates)
    );
    spyOn(User, "disable").and.callFake((user, updates) =>
      User.set(user.uid, updates)
    );
    spyOn(global, "fetch").and.callFake(async () => ({
      ok: true,
      json: async () => ({ id: "I-TEST", status: "ACTIVE" }),
    }));
    stripeClient = {
      subscriptions: {
        retrieve: async (id) => ({
          id,
          customer: "cus_test",
          status: "active",
        }),
      },
    };
    stripe._setStripeClient(stripeClient);
  });
  afterEach(function () {
    config.stripe.webhook_secret = stripeSecret;
    config.paypal.webhook_id = paypalID;
    stripe._resetStripeClient();
  });
  const stripeRequest = () => ({ body: Buffer.from(JSON.stringify(event)) });
  it("acknowledges Stripe only after the update completes", async function () {
    let save;
    let started;
    const saving = new Promise((resolve) => {
      started = resolve;
    });
    User.set.and.callFake(
      () =>
        new Promise((resolve) => {
          save = resolve;
          started();
        })
    );
    const res = response();
    route(stripe)(stripeRequest(), res);
    await saving;
    expect(typeof save).toBe("function");
    expect(res.code).toBeUndefined();
    save(undefined);
    await res.done;
    expect(res.code).toBe(200);
  });
  it("returns a retryable Stripe response on a storage failure", async function () {
    User.set.and.callFake(async () => {
      throw new Error("temporary storage failure");
    });
    const res = response();
    route(stripe)(stripeRequest(), res);
    await res.done;
    expect(res.code).toBe(503);
  });
  it("returns a retryable Stripe response on a provider failure", async function () {
    stripeClient.subscriptions.retrieve = async () => {
      throw new Error("offline");
    };
    const res = response();
    route(stripe)(stripeRequest(), res);
    await res.done;
    expect(res.code).toBe(503);
    expect(User.set).not.toHaveBeenCalled();
  });
  it("preserves blog availability when the Stripe account is already enabled", async function () {
    const res = response();
    route(stripe)(stripeRequest(), res);
    await res.done;
    expect(User.enable).not.toHaveBeenCalled();
    expect(User.disable).not.toHaveBeenCalled();
    expect(User.set).toHaveBeenCalled();
    expect(res.code).toBe(200);
  });
  it("settles PayPal network failures without updating the user", async function () {
    global.fetch.and.callFake(async () => {
      throw new Error("offline");
    });
    const res = response();
    await route(paypal)({ body: paypalEvent }, res);
    expect(res.code).toBe(503);
    expect(User.set).not.toHaveBeenCalled();
  });
  it("settles PayPal JSON failures without updating the user", async function () {
    global.fetch.and.callFake(async () => ({
      ok: true,
      json: async () => {
        throw new Error("bad JSON");
      },
    }));
    const res = response();
    await route(paypal)({ body: paypalEvent }, res);
    expect(res.code).toBe(503);
    expect(User.set).not.toHaveBeenCalled();
  });
  it("does not persist a PayPal HTTP error body", async function () {
    global.fetch.and.callFake(async () => ({ ok: false, status: 500 }));
    const res = response();
    await route(paypal)({ body: paypalEvent }, res);
    expect(res.code).toBe(503);
    expect(User.set).not.toHaveBeenCalled();
  });
  it("rejects a PayPal response for a different subscription", async function () {
    global.fetch.and.callFake(async () => ({
      ok: true,
      json: async () => ({ id: "OTHER", status: "ACTIVE" }),
    }));
    const res = response();
    await route(paypal)({ body: paypalEvent }, res);
    expect(res.code).toBe(503);
    expect(User.set).not.toHaveBeenCalled();
  });
  it("waits for PayPal persistence and reports its failure", async function () {
    let save, started;
    const saving = new Promise((resolve) => {
      started = resolve;
    });
    User.set.and.callFake(
      () =>
        new Promise((_, reject) => {
          save = reject;
          started();
        })
    );
    const res = response();
    const handling = route(paypal)({ body: paypalEvent }, res);
    await saving;
    expect(res.code).toBeUndefined();
    save(new Error("temporary storage failure"));
    await handling;
    expect(res.code).toBe(503);
  });
  it("acknowledges a persisted PayPal subscription", async function () {
    const res = response();
    await route(paypal)({ body: paypalEvent }, res);
    expect(res.code).toBe(200);
    expect(User.set).toHaveBeenCalled();
    expect(User.enable).not.toHaveBeenCalled();
    expect(User.disable).not.toHaveBeenCalled();
  });
  it("keeps malformed PayPal events as client errors", async function () {
    const res = response();
    await route(paypal)({ body: { event_type: paypalEvent.event_type } }, res);
    expect(res.code).toBe(400);
    expect(global.fetch).not.toHaveBeenCalled();
  });
  describe("PayPal signature", function () {
    const VERIFY = "/v1/notifications/verify-webhook-signature";
    const headers = {
      "paypal-auth-algo": "SHA256withRSA",
      "paypal-cert-url": "https://api.paypal.com/cert.pem",
      "paypal-transmission-id": "transmission-1",
      "paypal-transmission-sig": "signature",
      "paypal-transmission-time": "2026-12-16T00:00:00Z",
    };

    beforeEach(function () {
      config.paypal.webhook_id = "WH-TEST";
      this.verification = "SUCCESS";
      global.fetch.and.callFake(async (url) => ({
        ok: true,
        json: async () =>
          String(url).endsWith(VERIFY)
            ? { verification_status: this.verification }
            : { id: "I-TEST", status: "ACTIVE" },
      }));
    });

    function urls() {
      return global.fetch.calls.allArgs().map((args) => String(args[0]));
    }

    it("asks PayPal to check the event and its headers against the webhook", async function () {
      const res = response();
      await route(paypal)({ body: paypalEvent, headers }, res);

      expect(res.code).toBe(200);
      expect(urls()[0]).toContain(VERIFY);
      const sent = JSON.parse(global.fetch.calls.argsFor(0)[1].body);
      expect(sent).toEqual({
        auth_algo: "SHA256withRSA",
        cert_url: "https://api.paypal.com/cert.pem",
        transmission_id: "transmission-1",
        transmission_sig: "signature",
        transmission_time: "2026-12-16T00:00:00Z",
        webhook_id: "WH-TEST",
        webhook_event: paypalEvent,
      });
      expect(User.set).toHaveBeenCalled();
    });

    it("rejects an event PayPal won't vouch for, changing nothing", async function () {
      this.verification = "FAILURE";

      const res = response();
      await route(paypal)({ body: paypalEvent, headers }, res);

      expect(res.code).toBe(400);
      expect(urls().length).toBe(1);
      expect(User.getByPayPalSubscriptionId).not.toHaveBeenCalled();
      expect(User.set).not.toHaveBeenCalled();
      expect(User.disable).not.toHaveBeenCalled();
    });

    it("still asks PayPal about an event without its headers, and rejects it", async function () {
      // PayPal can't vouch for a request that carries no signature
      this.verification = "FAILURE";

      const res = response();
      await route(paypal)(
        {
          body: {
            event_type: "BILLING.SUBSCRIPTION.CANCELLED",
            resource: { id: "I-TEST" },
          },
          headers: {},
        },
        res
      );

      expect(res.code).toBe(400);
      expect(urls()).toEqual([config.paypal.api_base + VERIFY]);
      const sent = JSON.parse(global.fetch.calls.argsFor(0)[1].body);
      expect(sent.transmission_sig).toBeUndefined();
      expect(sent.cert_url).toBeUndefined();
      expect(sent.webhook_id).toBe("WH-TEST");
      expect(User.set).not.toHaveBeenCalled();
      expect(User.disable).not.toHaveBeenCalled();
    });

    it("asks PayPal to retry when it can't check the signature", async function () {
      global.fetch.and.callFake(async () => {
        throw new Error("offline");
      });

      const res = response();
      await route(paypal)({ body: paypalEvent, headers }, res);

      expect(res.code).toBe(503);
      expect(User.getByPayPalSubscriptionId).not.toHaveBeenCalled();
      expect(User.set).not.toHaveBeenCalled();
    });
  });
  it("aborts a stalled PayPal request and returns a retryable response", async function () {
    jasmine.clock().install();
    try {
      let started;
      const fetching = new Promise((resolve) => {
        started = resolve;
      });
      global.fetch.and.callFake(
        (url, options) =>
          new Promise((resolve, reject) => {
            options.signal.addEventListener(
              "abort",
              () => reject(new Error("aborted")),
              { once: true }
            );
            started();
          })
      );
      const res = response();
      const handling = route(paypal)({ body: paypalEvent }, res);
      await fetching;
      jasmine.clock().tick(15001);
      await handling;
      expect(res.code).toBe(503);
      expect(User.set).not.toHaveBeenCalled();
    } finally {
      jasmine.clock().uninstall();
    }
  });

  describe("PayPal cancellation email", function () {
    const DAY = 24 * 60 * 60 * 1000;
    let claimed, failed, subscription;
    const cancel = (overrides) => {
      subscription = Object.assign(
        {
          id: "I-TEST",
          status: "CANCELLED",
          start_time: new Date(Date.now() - 200 * DAY).toISOString(),
          billing_info: {
            next_billing_time: new Date(Date.now() + 5 * DAY).toISOString(),
          },
        },
        overrides
      );
    };
    beforeEach(function () {
      claimed = new Set();
      failed = new Set();
      user.paypal = { status: "ACTIVE" };
      cancel();
      global.fetch.and.callFake(async () => ({
        ok: true,
        json: async () => subscription,
      }));
      spyOn(client, "set").and.callFake(async (k, v, options) =>
        options.NX && claimed.has(k) ? null : (claimed.add(k), "OK")
      );
      spyOn(client, "getDel").and.callFake(async (k) => {
        const had = failed.has(k);
        failed.delete(k);
        return had ? "failed" : null;
      });
      [
        "CANCELLED",
        "CANCELLED_FIRST_PERIOD",
        "CLOSED",
        "ALREADY_CANCELLED",
      ].forEach((name) =>
        spyOn(email, name).and.returnValue(Promise.resolve())
      );
    });
    afterEach(function () {
      delete user.paypal;
      user.isDisabled = false;
    });
    it("sends the cancellation email on the first CANCELLED transition", async function () {
      await paypal.updateSubscription("I-TEST");
      expect(email.CANCELLED).toHaveBeenCalledTimes(1);
      expect(email.CANCELLED).toHaveBeenCalledWith("test-user", {});
      expect(email.CANCELLED_FIRST_PERIOD).not.toHaveBeenCalled();
      expect(client.set).toHaveBeenCalledWith(
        "user:test-user:paypal_cancel_email:I-TEST",
        "1",
        { NX: true, EX: (90 * DAY) / 1000 }
      );
    });
    it("sends the first-period variant within 30 days of the start", async function () {
      cancel({ start_time: new Date(Date.now() - 3 * DAY).toISOString() });
      await paypal.updateSubscription("I-TEST");
      expect(email.CANCELLED_FIRST_PERIOD).toHaveBeenCalledTimes(1);
      expect(email.CANCELLED_FIRST_PERIOD).toHaveBeenCalledWith(
        "test-user",
        {}
      );
      expect(email.CANCELLED).not.toHaveBeenCalled();
    });
    it("sends it once when the update is retried or concurrent", async function () {
      await Promise.all([
        paypal.updateSubscription("I-TEST"),
        paypal.updateSubscription("I-TEST"),
      ]);
      user.paypal = { status: "CANCELLED" };
      await paypal.updateSubscription("I-TEST");
      expect(email.CANCELLED).toHaveBeenCalledTimes(1);
    });
    it("retries once on the next update after a failed send", async function () {
      const K = "user:test-user:paypal_cancel_email:I-TEST";
      const multi = {
        del: jasmine.createSpy("del"),
        set: jasmine.createSpy("set"),
      };
      multi.del.and.returnValue(multi);
      multi.set.and.returnValue(multi);
      multi.exec = () => {
        claimed.delete(K);
        failed.add(K + ":failed");
        return Promise.resolve([]);
      };
      spyOn(client, "multi").and.returnValue(multi);
      email.CANCELLED.and.callFake(() => Promise.reject(new Error("mailgun")));
      await paypal.updateSubscription("I-TEST");
      await new Promise((r) => setImmediate(r));
      expect(multi.del).toHaveBeenCalledWith(K);
      expect(multi.set).toHaveBeenCalledWith(K + ":failed", "1", {
        EX: (90 * DAY) / 1000,
      });
      email.CANCELLED.and.returnValue(Promise.resolve());
      user.paypal = { status: "CANCELLED" };
      await paypal.updateSubscription("I-TEST");
      await paypal.updateSubscription("I-TEST");
      expect(email.CANCELLED).toHaveBeenCalledTimes(2);
    });
    it("does not send it when the status was already CANCELLED", async function () {
      user.paypal = { status: "CANCELLED" };
      await paypal.updateSubscription("I-TEST");
      expect(client.set).not.toHaveBeenCalled();
      expect(email.CANCELLED).not.toHaveBeenCalled();
    });
    it("sends CLOSED instead when the paid period has ended", async function () {
      cancel({
        billing_info: {
          next_billing_time: new Date(Date.now() - DAY).toISOString(),
        },
      });
      await paypal.updateSubscription("I-TEST");
      expect(email.CLOSED).toHaveBeenCalledTimes(1);
      expect(email.CLOSED).toHaveBeenCalledWith("test-user");
      expect(email.CANCELLED).not.toHaveBeenCalled();
      expect(client.set).not.toHaveBeenCalled();
    });
    it("sends ALREADY_CANCELLED instead for a disabled account", async function () {
      user.isDisabled = true;
      await paypal.updateSubscription("I-TEST");
      expect(email.ALREADY_CANCELLED).toHaveBeenCalledTimes(1);
      expect(email.ALREADY_CANCELLED).toHaveBeenCalledWith("test-user");
      expect(email.CANCELLED).not.toHaveBeenCalled();
      expect(client.set).not.toHaveBeenCalled();
    });
    it("does not email when the save fails", async function () {
      User.set.and.callFake(async () => {
        throw new Error("down");
      });
      await expectAsync(paypal.updateSubscription("I-TEST")).toBeRejected();
      expect(client.set).not.toHaveBeenCalled();
      expect(email.CANCELLED).not.toHaveBeenCalled();
    });
  });

  // A PayPal customer behind on payments keeps their sites through the same
  // grace period as a card customer, and is told at once
  describe("PayPal missed payments", function () {
    const DAY = 24 * 60 * 60 * 1000;
    const paypalOverdue = require("../../models/user/paypalOverdue");
    let subscription;

    function missed(status) {
      subscription = {
        id: "I-TEST",
        status: status,
        billing_info: {
          last_payment: {
            time: new Date(Date.now() - 400 * DAY).toISOString(),
          },
          last_failed_payment: {
            time: new Date(Date.now() - 20 * DAY).toISOString(),
          },
          failed_payments_count: 3,
          outstanding_balance: { value: "44.00", currency_code: "USD" },
        },
      };
    }

    beforeEach(function () {
      missed("SUSPENDED");
      user.paypal = { status: "ACTIVE" };
      global.fetch.and.callFake(async () => ({
        ok: true,
        json: async () => subscription,
      }));
      spyOn(paypalOverdue, "sendFirst").and.returnValue(Promise.resolve(true));
    });

    afterEach(function () {
      delete user.paypal;
      user.isDisabled = false;
    });

    it("keeps the sites up when PayPal suspends for missed payments, and emails", async function () {
      await paypal.updateSubscription("I-TEST");

      expect(User.disable).not.toHaveBeenCalled();
      expect(User.set).toHaveBeenCalled();
      expect(paypalOverdue.sendFirst).toHaveBeenCalledTimes(1);
      expect(paypalOverdue.sendFirst.calls.argsFor(0)[0].paypal.status).toBe(
        "SUSPENDED"
      );
    });

    it("emails while PayPal is still retrying an ACTIVE subscription", async function () {
      missed("ACTIVE");

      await paypal.updateSubscription("I-TEST");

      expect(paypalOverdue.sendFirst).toHaveBeenCalledTimes(1);
    });

    it("does not reopen a closed account that is ACTIVE but still unpaid", async function () {
      missed("ACTIVE");
      user.isDisabled = true;

      await paypal.updateSubscription("I-TEST");

      expect(User.enable).not.toHaveBeenCalled();
    });

    it("reopens a closed account once PayPal shows it paid", async function () {
      missed("ACTIVE");
      subscription.billing_info.failed_payments_count = 0;
      subscription.billing_info.last_payment.time = new Date().toISOString();
      subscription.billing_info.outstanding_balance.value = "0.00";
      user.isDisabled = true;

      await paypal.updateSubscription("I-TEST");

      expect(User.enable).toHaveBeenCalled();
      expect(paypalOverdue.sendFirst).not.toHaveBeenCalled();
    });

    it("keeps open an account Blot took the balance for but PayPal left suspended", async function () {
      const paypalCapture = require("../../models/user/paypalCapture");
      const key = require("../../models/user/key");

      // Suspended with nothing owed, as if by hand
      subscription.billing_info = {
        last_payment: { time: new Date().toISOString() },
      };

      await client.set(
        key.paypalCapturedAwaitingActivation(user.uid, "I-TEST"),
        "1"
      );

      try {
        await paypal.updateSubscription("I-TEST");
        expect(User.disable).not.toHaveBeenCalled();

        await paypalCapture.activated(user.uid, "I-TEST");
        await paypal.updateSubscription("I-TEST");
        expect(User.disable).toHaveBeenCalled();
      } finally {
        await paypalCapture.activated(user.uid, "I-TEST");
      }
    });

    it("finds the subscription of a sale event", async function () {
      const res = response();

      await route(paypal)(
        {
          body: {
            event_type: "PAYMENT.SALE.DENIED",
            resource: { id: "SALE-1", billing_agreement_id: "I-TEST" },
          },
        },
        res
      );

      expect(res.code).toBe(200);
      expect(User.getByPayPalSubscriptionId).toHaveBeenCalledWith("I-TEST");
      expect(paypalOverdue.sendFirst).toHaveBeenCalledTimes(1);
    });

    it("acknowledges a sale that isn't a subscription payment", async function () {
      const res = response();

      await route(paypal)(
        { body: { event_type: "PAYMENT.SALE.COMPLETED", resource: {} } },
        res
      );

      expect(res.code).toBe(200);
      expect(User.set).not.toHaveBeenCalled();
    });
  });
});
