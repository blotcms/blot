const Blog = require("models/blog");
const email = require("helper/email");
const User = require("models/user");
const webhook = require("dashboard/webhooks/stripe_webhook");
const syncPaymentMethods = require("models/user/syncPaymentMethods");
const client = require("models/client");
const key = require("models/user/key");

const setUser = User.set;
const getUser = User.getById;
const getBlog = (by) => Blog.get(by);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Stripe subscription webhooks", function () {
  global.test.server(webhook);
  global.test.blog();

  beforeEach(async function () {
    const uniqueSuffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    this.customerId = `cus_${uniqueSuffix}`;
    this.subscriptionId = `sub_${uniqueSuffix}`;

    await setUser(this.user.uid, {
      subscription: {
        id: this.subscriptionId,
        customer: this.customerId,
        status: "past_due",
        plan: { amount: 500, interval: "month" },
        quantity: 1,
        cancel_at_period_end: false,
      },
    });
  });

  beforeEach(function () {
    this.stripeClient = {
      customers: {
        retrieveSubscription: jasmine
          .createSpy("retrieveSubscription")
          .and.callFake(async (customerId, subscriptionId) => ({
            id: subscriptionId,
            customer: customerId,
            status: "active",
            plan: { amount: 700, interval: "month" },
            quantity: 2,
            cancel_at_period_end: false,
          })),
      },
    };

    webhook._setStripeClient(this.stripeClient);

    // The client pinned to 2020-08-27, which reads invoices
    this.pinnedClient = {
      invoices: {
        list: jasmine
          .createSpy("invoices.list")
          .and.returnValue(Promise.resolve({ data: [] })),
        retrieve: jasmine.createSpy("invoices.retrieve"),
      },
    };

    syncPaymentMethods._setStripeClient(this.pinnedClient);
  });

  afterEach(function () {
    webhook._resetStripeClient();
    syncPaymentMethods._resetStripeClient();
  });

  function post(test, event) {
    return test.fetch("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });
  }

  function subscriptionUpdated(test) {
    return {
      type: "customer.subscription.updated",
      data: {
        object: { id: test.subscriptionId, customer: test.customerId },
      },
    };
  }

  // The subscription as Blot last saved it, before the event
  function stored(test, status) {
    return setUser(test.user.uid, {
      subscription: {
        id: test.subscriptionId,
        customer: test.customerId,
        status: status,
        plan: { amount: 500, interval: "month" },
        quantity: 1,
        cancel_at_period_end: false,
      },
    });
  }

  function pastDue(test) {
    test.stripeClient.customers.retrieveSubscription.and.callFake(
      async (customerId, subscriptionId) => ({
        id: subscriptionId,
        customer: customerId,
        status: "past_due",
        plan: { amount: 500, interval: "month" },
        quantity: 1,
        cancel_at_period_end: false,
      })
    );
  }

  describe("renewals waiting for 3D Secure", function () {
    beforeEach(function () {
      spyOn(email, "OVERDUE");
      spyOn(email, "CONFIRM_PAYMENT").and.returnValue(Promise.resolve());

      this.invoice = {
        id: "in_" + this.subscriptionId,
        object: "invoice",
        customer: this.customerId,
        subscription: this.subscriptionId,
        status: "open",
        billing_reason: "subscription_cycle",
        amount_due: 500,
        payment_intent: { id: "pi_1", status: "requires_action" },
      };

      this.pinnedClient.invoices.retrieve.and.callFake(
        async () => this.invoice
      );

      this.actionRequired = {
        type: "invoice.payment_action_required",
        request: null,
        data: { object: { id: this.invoice.id, object: "invoice" } },
      };
    });

    afterEach(async function () {
      await client.del(key.confirmPaymentEmail(this.user.uid, this.invoice.id));
    });

    it("asks the customer to confirm the payment", async function () {
      const response = await post(this, this.actionRequired);

      expect(response.status).toBe(200);
      expect(this.pinnedClient.invoices.retrieve).toHaveBeenCalledWith(
        this.invoice.id,
        { expand: ["payment_intent"] }
      );
      expect(email.CONFIRM_PAYMENT).toHaveBeenCalledWith(this.user.uid, {
        amountDue: "$5",
        last4: "",
      });
      expect(email.OVERDUE).not.toHaveBeenCalled();
    });

    it("names the card on file", async function () {
      await setUser(this.user.uid, {
        paymentMethods: [
          { id: "pm_old", last4: "1111", isDefault: false },
          { id: "pm_1", last4: "3184", isDefault: true },
        ],
      });

      await post(this, this.actionRequired);

      expect(email.CONFIRM_PAYMENT.calls.argsFor(0)[1].last4).toBe("3184");
    });

    it("sends the email once when Stripe retries the event", async function () {
      expect((await post(this, this.actionRequired)).status).toBe(200);
      expect((await post(this, this.actionRequired)).status).toBe(200);

      expect(email.CONFIRM_PAYMENT).toHaveBeenCalledTimes(1);
    });

    it("lets Stripe retry when the email fails to send", async function () {
      email.CONFIRM_PAYMENT.and.callFake(async () => {
        throw new Error("Mailgun is down");
      });

      expect((await post(this, this.actionRequired)).status).toBe(503);

      email.CONFIRM_PAYMENT.and.returnValue(Promise.resolve());

      expect((await post(this, this.actionRequired)).status).toBe(200);
      expect(email.CONFIRM_PAYMENT).toHaveBeenCalledTimes(2);
    });

    it("leaves a payment the customer is making on a Blot page to that page", async function () {
      this.actionRequired.request = "req_123";
      expect((await post(this, this.actionRequired)).status).toBe(200);

      this.actionRequired.request = { id: "req_123", idempotency_key: null };
      expect((await post(this, this.actionRequired)).status).toBe(200);

      expect(this.pinnedClient.invoices.retrieve).not.toHaveBeenCalled();
      expect(email.CONFIRM_PAYMENT).not.toHaveBeenCalled();
    });

    it("ignores an invoice that isn't a renewal", async function () {
      this.invoice.billing_reason = "subscription_create";

      expect((await post(this, this.actionRequired)).status).toBe(200);
      expect(email.CONFIRM_PAYMENT).not.toHaveBeenCalled();
    });

    it("ignores an invoice that has been paid since", async function () {
      this.invoice.status = "paid";
      this.invoice.payment_intent.status = "succeeded";

      expect((await post(this, this.actionRequired)).status).toBe(200);
      expect(email.CONFIRM_PAYMENT).not.toHaveBeenCalled();
    });

    it("ignores a customer who isn't on Blot", async function () {
      this.invoice.customer = "cus_not_on_blot";

      expect((await post(this, this.actionRequired)).status).toBe(200);
      expect(email.CONFIRM_PAYMENT).not.toHaveBeenCalled();
    });

    it("acknowledges an invoice Stripe no longer has", async function () {
      this.pinnedClient.invoices.retrieve.and.callFake(async () => {
        const err = new Error("No such invoice");
        err.type = "StripeInvalidRequestError";
        throw err;
      });

      expect((await post(this, this.actionRequired)).status).toBe(200);
    });

    it("lets Stripe retry when Stripe can't be reached", async function () {
      this.pinnedClient.invoices.retrieve.and.callFake(async () => {
        const err = new Error("offline");
        err.type = "StripeConnectionError";
        throw err;
      });

      expect((await post(this, this.actionRequired)).status).toBe(503);
    });

    it("sends the confirm email instead of OVERDUE when the subscription falls past_due", async function () {
      await stored(this, "active");
      pastDue(this);
      this.pinnedClient.invoices.list.and.callFake(async () => ({
        data: [this.invoice],
      }));

      expect((await post(this, subscriptionUpdated(this))).status).toBe(200);

      expect(this.pinnedClient.invoices.list).toHaveBeenCalledWith({
        subscription: this.subscriptionId,
        status: "open",
        limit: 10,
        expand: ["data.payment_intent"],
      });
      expect(email.CONFIRM_PAYMENT).toHaveBeenCalledTimes(1);
      expect(email.OVERDUE).not.toHaveBeenCalled();
      expect((await getUser(this.user.uid)).subscription.status).toBe(
        "past_due"
      );
    });

    it("sends one email when both the subscription and invoice events arrive", async function () {
      await stored(this, "active");
      pastDue(this);
      this.pinnedClient.invoices.list.and.callFake(async () => ({
        data: [this.invoice],
      }));

      await post(this, subscriptionUpdated(this));
      await post(this, this.actionRequired);

      expect(email.CONFIRM_PAYMENT).toHaveBeenCalledTimes(1);
      expect(email.OVERDUE).not.toHaveBeenCalled();
    });

    it("still sends OVERDUE when a card was declined", async function () {
      await stored(this, "active");
      pastDue(this);
      this.invoice.payment_intent.status = "requires_payment_method";
      this.pinnedClient.invoices.list.and.callFake(async () => ({
        data: [this.invoice],
      }));

      await post(this, subscriptionUpdated(this));

      expect(email.OVERDUE).toHaveBeenCalledWith(this.user.uid);
      expect(email.CONFIRM_PAYMENT).not.toHaveBeenCalled();
    });
  });

  describe("errors", function () {
    beforeEach(function () {
      spyOn(email, "OVERDUE");
    });

    it("acknowledges a subscription Stripe no longer has", async function () {
      this.stripeClient.customers.retrieveSubscription.and.callFake(
        async () => {
          const err = new Error("Customer does not have a subscription");
          err.type = "StripeInvalidRequestError";
          throw err;
        }
      );

      expect((await post(this, subscriptionUpdated(this))).status).toBe(200);
      expect((await getUser(this.user.uid)).subscription.status).toBe(
        "past_due"
      );
    });

    it("acknowledges a customer who isn't on Blot", async function () {
      const event = subscriptionUpdated(this);
      event.data.object.customer = "cus_not_on_blot";

      expect((await post(this, event)).status).toBe(200);
    });

    it("sends no email when the save fails, so Stripe's retry sends it once", async function () {
      await stored(this, "active");
      pastDue(this);
      spyOn(User, "set").and.callFake(async () => {
        throw new Error("Redis is down");
      });

      expect((await post(this, subscriptionUpdated(this))).status).toBe(503);
      expect(email.OVERDUE).not.toHaveBeenCalled();

      // The shared blog's cleanup saves the user too
      User.set.and.callThrough();
    });
  });

  it("verifies the signature over the raw request body, as a Buffer", async function () {
    const config = require("config");
    const originalSecret = config.stripe.webhook_secret;
    const seen = [];

    config.stripe.webhook_secret = "whsec_test";
    this.stripeClient.webhooks = {
      constructEvent: jasmine
        .createSpy("constructEvent")
        .and.callFake((body, signature, secret) => {
          seen.push({ body, signature, secret });
          return { type: "ignored.event", data: { object: {} } };
        }),
    };

    // Whitespace and key order a re-serialised body would lose
    const raw = '{ "type":"ignored.event",  "data":{"object":{}} }';

    try {
      const response = await this.fetch("/", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": "t=1,v1=abc",
        },
        body: raw,
      });

      expect(response.status).toBe(200);
    } finally {
      config.stripe.webhook_secret = originalSecret;
    }

    expect(seen.length).toBe(1);
    expect(Buffer.isBuffer(seen[0].body)).toBe(true);
    expect(seen[0].body.toString("utf8")).toBe(raw);
    expect(seen[0].signature).toBe("t=1,v1=abc");
    expect(seen[0].secret).toBe("whsec_test");
  });

  describe("the second endpoint", function () {
    const config = require("config");

    beforeEach(function () {
      this.secrets = {
        webhook_secret: config.stripe.webhook_secret,
        webhook_secret_v2: config.stripe.webhook_secret_v2,
      };
      config.stripe.webhook_secret = "whsec_first";
      this.stripeClient.webhooks = {
        constructEvent: jasmine
          .createSpy("constructEvent")
          .and.returnValue({ type: "ignored.event", data: { object: {} } }),
      };
    });

    afterEach(function () {
      Object.assign(config.stripe, this.secrets);
    });

    function postSigned(test, path) {
      return test.fetch(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": "t=1,v1=abc",
        },
        body: '{"type":"ignored.event","data":{"object":{}}}',
      });
    }

    it("is verified with its own signing secret", async function () {
      config.stripe.webhook_secret_v2 = "whsec_second";

      const response = await postSigned(this, "/?version=2026-11-18.endive");

      expect(response.status).toBe(200);
      expect(
        this.stripeClient.webhooks.constructEvent.calls.argsFor(0)[2]
      ).toBe("whsec_second");
    });

    it("refuses events until its signing secret is set", async function () {
      config.stripe.webhook_secret_v2 = "";

      const response = await postSigned(this, "/?version=2026-11-18.endive");

      expect(response.status).toBe(503);
      expect(this.stripeClient.webhooks.constructEvent).not.toHaveBeenCalled();
    });

    it("leaves the first endpoint on the first secret", async function () {
      config.stripe.webhook_secret_v2 = "whsec_second";

      expect((await postSigned(this, "/")).status).toBe(200);
      expect(
        this.stripeClient.webhooks.constructEvent.calls.argsFor(0)[2]
      ).toBe("whsec_first");
    });
  });

  describe("an event delivered twice", function () {
    const stripeEvents = require("dashboard/webhooks/stripeEvents");

    beforeEach(function () {
      this.eventId = "evt_" + this.subscriptionId;
      spyOn(email, "OVERDUE");
    });

    afterEach(async function () {
      await client.del(stripeEvents.key(this.eventId));
    });

    it("is handled once, as when both endpoints deliver it", async function () {
      await stored(this, "active");
      pastDue(this);
      const event = Object.assign(subscriptionUpdated(this), {
        id: this.eventId,
      });

      expect((await post(this, event)).status).toBe(200);
      expect((await post(this, event)).status).toBe(200);

      expect(
        this.stripeClient.customers.retrieveSubscription
      ).toHaveBeenCalledTimes(1);
      expect(email.OVERDUE).toHaveBeenCalledTimes(1);
    });

    it("is handled again when the first delivery failed", async function () {
      await stored(this, "active");
      pastDue(this);
      const event = Object.assign(subscriptionUpdated(this), {
        id: this.eventId,
      });
      spyOn(User, "set").and.callFake(async () => {
        throw new Error("Redis is down");
      });

      expect((await post(this, event)).status).toBe(503);

      User.set.and.callThrough();

      expect((await post(this, event)).status).toBe(200);
      expect(
        this.stripeClient.customers.retrieveSubscription
      ).toHaveBeenCalledTimes(2);
      expect(email.OVERDUE).toHaveBeenCalledTimes(1);
    });
  });

  it("preserves an independently disabled blog on an active subscription update", async function () {
    await Blog.set(this.blog.id, { isDisabled: true });
    const event = {
      type: "customer.subscription.updated",
      data: { object: { id: this.subscriptionId, customer: this.customerId } },
    };

    const response = await this.fetch("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });

    expect(response.status).toBe(200);
    expect((await getUser(this.user.uid)).isDisabled).toBe(false);
    expect((await getBlog({ id: this.blog.id })).isDisabled).toBe(true);
  });

  it("updates subscription details on update event", async function () {
    const event = {
      type: "customer.subscription.updated",
      data: {
        object: {
          id: this.subscriptionId,
          customer: this.customerId,
          status: "active",
          plan: { amount: 700, interval: "month" },
          quantity: 2,
          cancel_at_period_end: false,
        },
      },
    };

    const response = await this.fetch("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });

    expect(response.status).toBe(200);
    expect(
      this.stripeClient.customers.retrieveSubscription
    ).toHaveBeenCalledWith(this.customerId, this.subscriptionId);

    await delay(100);

    const user = await getUser(this.user.uid);
    expect(user.subscription.status).toBe("active");
    expect(user.subscription.quantity).toBe(2);
    expect(user.subscription.plan.amount).toBe(700);
    expect(user.isDisabled).toBe(false);

    const blog = await getBlog({ id: this.blog.id });
    expect(blog.isDisabled).toBe(false);
  });

  describe("overdue notifications", function () {
    beforeEach(function () {
      spyOn(email, "OVERDUE");
    });

    async function sendPastDueUpdate(test, cancelAtPeriodEnd) {
      test.stripeClient.customers.retrieveSubscription.and.callFake(
        async (customerId, subscriptionId) => ({
          id: subscriptionId,
          customer: customerId,
          status: "past_due",
          plan: { amount: 500, interval: "month" },
          quantity: 1,
          cancel_at_period_end: cancelAtPeriodEnd,
        })
      );

      const response = await test.fetch("/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "customer.subscription.updated",
          data: {
            object: { id: test.subscriptionId, customer: test.customerId },
          },
        }),
      });

      expect(response.status).toBe(200);
    }

    it("sends the overdue email when the subscription falls past_due", async function () {
      await stored(this, "active");
      await sendPastDueUpdate(this, false);
      expect(email.OVERDUE).toHaveBeenCalledWith(this.user.uid);
    });

    it("sends nothing on a later update while it stays past_due", async function () {
      // As when the customer adds a card on the overdue payment page
      await sendPastDueUpdate(this, false);
      expect(email.OVERDUE).not.toHaveBeenCalled();
    });

    it("sends the overdue email for a new subscription that falls past_due", async function () {
      await setUser(this.user.uid, {
        subscription: {
          id: "sub_replaced",
          customer: this.customerId,
          status: "past_due",
        },
      });
      await sendPastDueUpdate(this, false);
      expect(email.OVERDUE).toHaveBeenCalledWith(this.user.uid);
    });

    it("does not send the overdue email once the subscription is cancelled", async function () {
      await stored(this, "active");
      await sendPastDueUpdate(this, true);
      expect(email.OVERDUE).not.toHaveBeenCalled();
    });
  });

  it("disables the account on deleted event", async function () {
    this.stripeClient.customers.retrieveSubscription.and.callFake(
      async (customerId, subscriptionId) => ({
        id: subscriptionId,
        customer: customerId,
        status: "canceled",
        plan: { amount: 500, interval: "month" },
        quantity: 1,
        cancel_at_period_end: false,
      })
    );

    const event = {
      type: "customer.subscription.deleted",
      data: {
        object: {
          id: this.subscriptionId,
          customer: this.customerId,
          status: "canceled",
          plan: { amount: 500, interval: "month" },
          quantity: 1,
          cancel_at_period_end: false,
        },
      },
    };

    const response = await this.fetch("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });

    expect(response.status).toBe(200);
    expect(
      this.stripeClient.customers.retrieveSubscription
    ).toHaveBeenCalledWith(this.customerId, this.subscriptionId);

    await delay(100);

    const user = await getUser(this.user.uid);
    expect(user.subscription.status).toBe("canceled");
    expect(user.isDisabled).toBe(true);

    const blog = await getBlog({ id: this.blog.id });
    expect(blog.isDisabled).toBe(true);
  });

  it("disables active subscriptions once cancel_at_period_end has elapsed", async function () {
    await setUser(this.user.uid, {
      subscription: {
        id: this.subscriptionId,
        customer: this.customerId,
        status: "active",
        plan: { amount: 500, interval: "month" },
        quantity: 1,
        cancel_at_period_end: true,
      },
    });

    this.stripeClient.customers.retrieveSubscription.and.callFake(
      async (customerId, subscriptionId) => ({
        id: subscriptionId,
        customer: customerId,
        status: "active",
        plan: { amount: 500, interval: "month" },
        quantity: 1,
        cancel_at_period_end: true,
        current_period_end: Math.floor(Date.now() / 1000) - 10,
      })
    );

    const event = {
      type: "customer.subscription.updated",
      data: {
        object: {
          id: this.subscriptionId,
          customer: this.customerId,
        },
      },
    };

    const response = await this.fetch("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });

    expect(response.status).toBe(200);

    await delay(100);

    const user = await getUser(this.user.uid);
    expect(user.subscription.status).toBe("active");
    expect(user.subscription.cancel_at_period_end).toBe(true);
    expect(user.isDisabled).toBe(true);

    const blog = await getBlog({ id: this.blog.id });
    expect(blog.isDisabled).toBe(true);
  });

  it("re-enables disabled accounts when subscription becomes active", async function () {
    await setUser(this.user.uid, {
      isDisabled: true,
      subscription: {
        id: this.subscriptionId,
        customer: this.customerId,
        status: "canceled",
        plan: { amount: 500, interval: "month" },
        quantity: 1,
        cancel_at_period_end: false,
      },
    });

    await Blog.set(this.blog.id, { isDisabled: true });

    const event = {
      type: "customer.subscription.updated",
      data: {
        object: {
          id: this.subscriptionId,
          customer: this.customerId,
          status: "active",
          plan: { amount: 700, interval: "month" },
          quantity: 2,
          cancel_at_period_end: false,
        },
      },
    };

    const response = await this.fetch("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });

    expect(response.status).toBe(200);

    await delay(100);

    const user = await getUser(this.user.uid);
    expect(user.subscription.status).toBe("active");
    expect(user.isDisabled).toBe(false);

    const blog = await getBlog({ id: this.blog.id });
    expect(blog.isDisabled).toBe(false);
  });

  it("returns 503 when subscription retrieval fails", async function () {
    this.stripeClient.customers.retrieveSubscription.and.callFake(async () => {
      throw new Error("nope");
    });

    const event = {
      type: "customer.subscription.updated",
      data: {
        object: {
          id: this.subscriptionId,
          customer: this.customerId,
          status: "active",
          plan: { amount: 700, interval: "month" },
          quantity: 2,
          cancel_at_period_end: false,
        },
      },
    };

    const response = await this.fetch("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });

    expect(response.status).toBe(503);
    expect(this.stripeClient.customers.retrieveSubscription).toHaveBeenCalled();

    await delay(100);

    const user = await getUser(this.user.uid);
    expect(user.subscription.status).toBe("past_due");
    expect(user.isDisabled).toBe(false);

    const blog = await getBlog({ id: this.blog.id });
    expect(blog.isDisabled).toBe(false);
  });

  it("returns 400 for malformed payloads without touching state", async function () {
    const malformedEvent = {
      data: {
        object: {
          id: this.subscriptionId,
          customer: this.customerId,
        },
      },
    };

    const response = await this.fetch("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(malformedEvent),
    });

    expect(response.status).toBe(400);
    expect(
      this.stripeClient.customers.retrieveSubscription
    ).not.toHaveBeenCalled();

    await delay(100);

    const user = await getUser(this.user.uid);
    expect(user.subscription.status).toBe("past_due");
    expect(user.subscription.quantity).toBe(1);
    expect(user.subscription.plan.amount).toBe(500);
    expect(user.isDisabled).toBe(false);

    const blog = await getBlog({ id: this.blog.id });
    expect(blog.isDisabled).toBe(false);
  });
});
