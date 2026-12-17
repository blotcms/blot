const Blog = require("../../models/blog");
const email = require("../../helper/email");
const User = require("../../models/user");
const webhook = require("../webhooks/stripe_webhook");
const client = require("../../models/client");
const key = require("../../models/user/key");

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
      subscriptions: {
        retrieve: jasmine
          .createSpy("subscriptions.retrieve")
          .and.callFake(async (subscriptionId) => ({
            id: subscriptionId,
            customer: this.customerId,
            status: "active",
            plan: { amount: 700, interval: "month" },
            quantity: 2,
            cancel_at_period_end: false,
          })),
      },
    };

    this.stripeClient.invoices = {
      list: jasmine
        .createSpy("invoices.list")
        .and.returnValue(Promise.resolve({ data: [] })),
      retrieve: jasmine.createSpy("invoices.retrieve"),
    };

    webhook._setStripeClient(this.stripeClient);
  });

  afterEach(function () {
    webhook._resetStripeClient();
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
    test.stripeClient.subscriptions.retrieve.and.callFake(
      async (subscriptionId) => ({
        id: subscriptionId,
        customer: test.customerId,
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
        parent: {
          type: "subscription_details",
          subscription_details: { subscription: this.subscriptionId },
        },
        status: "open",
        billing_reason: "subscription_cycle",
        amount_due: 500,
        payments: { data: [] },
      };

      // Expanded from the invoice's payments
      this.intent = { id: "pi_1", status: "requires_action" };
      this.invoice.payments.data.push({
        is_default: true,
        status: "open",
        payment: { type: "payment_intent", payment_intent: this.intent },
      });

      this.stripeClient.invoices.retrieve.and.callFake(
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
      expect(this.stripeClient.invoices.retrieve).toHaveBeenCalledWith(
        this.invoice.id,
        { expand: ["payments.data.payment.payment_intent"] }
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

      expect(this.stripeClient.invoices.retrieve).not.toHaveBeenCalled();
      expect(email.CONFIRM_PAYMENT).not.toHaveBeenCalled();
    });

    it("ignores an invoice that isn't a renewal", async function () {
      this.invoice.billing_reason = "subscription_create";

      expect((await post(this, this.actionRequired)).status).toBe(200);
      expect(email.CONFIRM_PAYMENT).not.toHaveBeenCalled();
    });

    it("ignores an invoice that has been paid since", async function () {
      this.invoice.status = "paid";
      this.intent.status = "succeeded";

      expect((await post(this, this.actionRequired)).status).toBe(200);
      expect(email.CONFIRM_PAYMENT).not.toHaveBeenCalled();
    });

    it("ignores a customer who isn't on Blot", async function () {
      this.invoice.customer = "cus_not_on_blot";

      expect((await post(this, this.actionRequired)).status).toBe(200);
      expect(email.CONFIRM_PAYMENT).not.toHaveBeenCalled();
    });

    it("acknowledges an invoice Stripe no longer has", async function () {
      this.stripeClient.invoices.retrieve.and.callFake(async () => {
        const err = new Error("No such invoice");
        err.type = "StripeInvalidRequestError";
        throw err;
      });

      expect((await post(this, this.actionRequired)).status).toBe(200);
    });

    it("lets Stripe retry when Stripe can't be reached", async function () {
      this.stripeClient.invoices.retrieve.and.callFake(async () => {
        const err = new Error("offline");
        err.type = "StripeConnectionError";
        throw err;
      });

      expect((await post(this, this.actionRequired)).status).toBe(503);
    });

    it("sends the confirm email instead of OVERDUE when the subscription falls past_due", async function () {
      await stored(this, "active");
      pastDue(this);
      this.stripeClient.invoices.list.and.callFake(async () => ({
        data: [this.invoice],
      }));

      expect((await post(this, subscriptionUpdated(this))).status).toBe(200);

      expect(this.stripeClient.invoices.list).toHaveBeenCalledWith({
        subscription: this.subscriptionId,
        status: "open",
        limit: 10,
        expand: ["data.payments"],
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
      this.stripeClient.invoices.list.and.callFake(async () => ({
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
      this.intent.status = "requires_payment_method";
      this.stripeClient.invoices.list.and.callFake(async () => ({
        data: [this.invoice],
      }));

      await post(this, subscriptionUpdated(this));

      expect(email.OVERDUE).toHaveBeenCalledWith(
        this.user.uid,
        jasmine.any(Object)
      );
      expect(email.CONFIRM_PAYMENT).not.toHaveBeenCalled();
    });
  });

  describe("errors", function () {
    beforeEach(function () {
      spyOn(email, "OVERDUE");
    });

    it("acknowledges a subscription Stripe no longer has", async function () {
      this.stripeClient.subscriptions.retrieve.and.callFake(async () => {
        const err = new Error("Customer does not have a subscription");
        err.type = "StripeInvalidRequestError";
        throw err;
      });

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
    const config = require("../../config");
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

  it("ignores the version Stripe names in the query", async function () {
    const config = require("../../config");
    const originalSecret = config.stripe.webhook_secret;

    config.stripe.webhook_secret = "whsec_test";
    this.stripeClient.webhooks = {
      constructEvent: jasmine
        .createSpy("constructEvent")
        .and.returnValue({ type: "ignored.event", data: { object: {} } }),
    };

    try {
      const response = await this.fetch("/?version=2026-11-18.endive", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": "t=1,v1=abc",
        },
        body: '{"type":"ignored.event","data":{"object":{}}}',
      });

      expect(response.status).toBe(200);
    } finally {
      config.stripe.webhook_secret = originalSecret;
    }

    expect(this.stripeClient.webhooks.constructEvent.calls.argsFor(0)[2]).toBe(
      "whsec_test"
    );
  });

  // Stripe's own SDK checks the signature, as in production: only the
  // subscription lookups are faked
  describe("a signed event", function () {
    const config = require("../../config");
    const Stripe = require("stripe");
    const stripeEvents = require("../webhooks/stripeEvents");
    const SECRET = "whsec_spec";
    const sdk = new Stripe("sk_test_spec");

    beforeEach(function () {
      this.originalSecret = config.stripe.webhook_secret;
      config.stripe.webhook_secret = SECRET;
      this.stripeClient.webhooks = sdk.webhooks;
      this.eventId = "evt_signed_" + this.subscriptionId;
      this.payload = JSON.stringify(
        Object.assign(subscriptionUpdated(this), { id: this.eventId })
      );
      spyOn(console, "error");
    });

    afterEach(async function () {
      config.stripe.webhook_secret = this.originalSecret;
      await client.del(stripeEvents.key(this.eventId));
    });

    function send(test, body, signature) {
      const headers = { "content-type": "application/json" };
      if (signature) headers["stripe-signature"] = signature;
      return test.fetch("/", { method: "POST", headers, body });
    }

    function sign(payload, options) {
      return sdk.webhooks.generateTestHeaderString(
        Object.assign({ payload: payload, secret: SECRET }, options)
      );
    }

    // Nothing was read from Stripe or saved, and the event wasn't claimed,
    // so a genuine delivery of it is still handled
    async function expectUnchanged(test) {
      expect(test.stripeClient.subscriptions.retrieve).not.toHaveBeenCalled();
      const user = await getUser(test.user.uid);
      expect(user.subscription.status).toBe("past_due");
      expect(user.subscription.quantity).toBe(1);

      const response = await send(test, test.payload, sign(test.payload));
      expect(response.status).toBe(200);
      expect((await getUser(test.user.uid)).subscription.status).toBe("active");
    }

    it("is handled when the signature matches", async function () {
      const response = await send(this, this.payload, sign(this.payload));

      expect(response.status).toBe(200);
      const user = await getUser(this.user.uid);
      expect(user.subscription.status).toBe("active");
      expect(user.subscription.quantity).toBe(2);
    });

    it("is rejected without a signature, changing nothing", async function () {
      const response = await send(this, this.payload, null);

      expect(response.status).toBe(400);
      await expectUnchanged(this);
    });

    it("is rejected when the body was changed after signing, changing nothing", async function () {
      const signature = sign(this.payload);
      const forged = this.payload.replace(this.subscriptionId, "sub_forged");

      const response = await send(this, forged, signature);

      expect(response.status).toBe(400);
      await expectUnchanged(this);
    });

    it("is rejected when signed with another secret, changing nothing", async function () {
      const response = await send(
        this,
        this.payload,
        sign(this.payload, { secret: "whsec_other" })
      );

      expect(response.status).toBe(400);
      await expectUnchanged(this);
    });

    it("is rejected when its signature is too old to trust, changing nothing", async function () {
      const response = await send(
        this,
        this.payload,
        sign(this.payload, {
          timestamp: Math.floor(Date.now() / 1000) - 60 * 60,
        })
      );

      expect(response.status).toBe(400);
      await expectUnchanged(this);
    });
  });

  // Each event makes the handler read the subscription from Stripe, so one
  // arriving late or out of order can only ever store Stripe's current state
  describe("an event delivered late", function () {
    beforeEach(function () {
      spyOn(email, "OVERDUE");
      spyOn(email, "CLOSED");
    });

    it("can't reopen an account whose subscription Stripe has since ended", async function () {
      await Blog.set(this.blog.id, { isDisabled: true });
      await setUser(this.user.uid, { isDisabled: true });
      await stored(this, "canceled");
      this.stripeClient.subscriptions.retrieve.and.callFake(
        async (subscriptionId) => ({
          id: subscriptionId,
          customer: this.customerId,
          status: "canceled",
          plan: { amount: 500, interval: "month" },
          quantity: 1,
        })
      );

      // An update from when it was still active
      const event = subscriptionUpdated(this);
      event.data.object.status = "active";
      spyOn(console, "error");

      const response = await post(this, event);

      expect(response.status).toBe(200);
      const user = await getUser(this.user.uid);
      expect(user.isDisabled).toBe(true);
      expect(user.subscription.status).toBe("canceled");
      expect((await getBlog({ id: this.blog.id })).isDisabled).toBe(true);
    });

    it("doesn't tell a customer who has since paid that their payment failed", async function () {
      await stored(this, "active");

      // The failed renewal's update arrives after the one for its payment
      const event = subscriptionUpdated(this);
      event.data.object.status = "past_due";

      const response = await post(this, event);

      expect(response.status).toBe(200);
      expect(email.OVERDUE).not.toHaveBeenCalled();
      const user = await getUser(this.user.uid);
      expect(user.subscription.status).toBe("active");
      expect(user.isDisabled).toBe(false);
    });

    it("tells the customer once when two updates report the same failed payment", async function () {
      await stored(this, "active");
      pastDue(this);

      const first = Object.assign(subscriptionUpdated(this), {
        id: "evt_first_" + this.subscriptionId,
      });
      const second = Object.assign(subscriptionUpdated(this), {
        id: "evt_second_" + this.subscriptionId,
      });

      try {
        expect((await post(this, first)).status).toBe(200);
        expect((await post(this, second)).status).toBe(200);
      } finally {
        const stripeEvents = require("../webhooks/stripeEvents");
        await client.del(stripeEvents.key(first.id));
        await client.del(stripeEvents.key(second.id));
      }

      expect(email.OVERDUE).toHaveBeenCalledTimes(1);
      expect((await getUser(this.user.uid)).isDisabled).toBe(false);
    });
  });

  describe("an event delivered twice", function () {
    const stripeEvents = require("../webhooks/stripeEvents");

    beforeEach(function () {
      this.eventId = "evt_" + this.subscriptionId;
      spyOn(email, "OVERDUE");
    });

    afterEach(async function () {
      await client.del(stripeEvents.key(this.eventId));
    });

    it("is handled once", async function () {
      await stored(this, "active");
      pastDue(this);
      const event = Object.assign(subscriptionUpdated(this), {
        id: this.eventId,
      });

      expect((await post(this, event)).status).toBe(200);
      expect((await post(this, event)).status).toBe(200);

      expect(this.stripeClient.subscriptions.retrieve).toHaveBeenCalledTimes(1);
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
      expect(this.stripeClient.subscriptions.retrieve).toHaveBeenCalledTimes(2);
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
    expect(this.stripeClient.subscriptions.retrieve).toHaveBeenCalledWith(
      this.subscriptionId,
      { expand: ["items.data.price.currency_options"] }
    );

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
      test.stripeClient.subscriptions.retrieve.and.callFake(
        async (subscriptionId) => ({
          id: subscriptionId,
          customer: test.customerId,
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
      expect(email.OVERDUE).toHaveBeenCalledWith(
        this.user.uid,
        jasmine.any(Object)
      );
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
      expect(email.OVERDUE).toHaveBeenCalledWith(
        this.user.uid,
        jasmine.any(Object)
      );
    });

    it("does not send the overdue email once the subscription is cancelled", async function () {
      await stored(this, "active");
      await sendPastDueUpdate(this, true);
      expect(email.OVERDUE).not.toHaveBeenCalled();
    });
  });

  describe("a deleted subscription", function () {
    beforeEach(function () {
      spyOn(email, "CLOSED");
      spyOn(email, "ALREADY_CANCELLED");

      this.ended = {
        id: this.subscriptionId,
        customer: this.customerId,
        status: "canceled",
        plan: { amount: 500, interval: "month" },
        quantity: 1,
        cancel_at_period_end: false,
        ended_at: Math.floor(Date.now() / 1000),
      };

      this.stripeClient.subscriptions.retrieve.and.callFake(async () =>
        Object.assign({}, this.ended)
      );

      this.stripeClient.customers = {
        retrieve: jasmine
          .createSpy("customers.retrieve")
          .and.callFake(async (id) => ({ id: id })),
      };
    });

    function deleted(test) {
      return {
        type: "customer.subscription.deleted",
        data: {
          object: {
            id: test.subscriptionId,
            customer: test.customerId,
            status: "canceled",
          },
        },
      };
    }

    it("stores it and closes the account", async function () {
      const response = await post(this, deleted(this));

      expect(response.status).toBe(200);
      expect(this.stripeClient.subscriptions.retrieve).toHaveBeenCalledWith(
        this.subscriptionId,
        { expand: ["items.data.price.currency_options"] }
      );

      const user = await getUser(this.user.uid);
      expect(user.subscription.status).toBe("canceled");
      expect(user.isDisabled).toBe(true);
      expect((await getBlog({ id: this.blog.id })).isDisabled).toBe(true);
      expect(email.CLOSED).toHaveBeenCalledWith(this.user.uid);
    });

    it("sends the customer nothing when the account was already closed", async function () {
      await setUser(this.user.uid, { isDisabled: true });

      await post(this, deleted(this));

      expect(email.CLOSED).not.toHaveBeenCalled();
      expect(email.ALREADY_CANCELLED).toHaveBeenCalledWith(this.user.uid);
    });

    it("leaves an account being deleted alone", async function () {
      this.stripeClient.customers.retrieve.and.callFake(async (id) => ({
        id: id,
        deleted: true,
      }));

      const response = await post(this, deleted(this));

      expect(response.status).toBe(200);
      const user = await getUser(this.user.uid);
      expect(user.subscription.status).toBe("past_due");
      expect(user.isDisabled).toBeFalsy();
      expect(email.CLOSED).not.toHaveBeenCalled();
    });

    it("keeps open an account that moved to PayPal", async function () {
      await setUser(this.user.uid, {
        paypal: { id: "I-NEW", status: "ACTIVE" },
      });

      const response = await post(this, deleted(this));

      expect(response.status).toBe(200);
      const user = await getUser(this.user.uid);
      expect(user.subscription.status).toBe("canceled");
      expect(user.isDisabled).toBeFalsy();
      expect(email.CLOSED).not.toHaveBeenCalled();
    });

    it("ignores a restart that expired before its first payment", async function () {
      this.ended.id = "sub_restart";
      this.ended.status = "incomplete_expired";

      const event = deleted(this);
      event.data.object.id = "sub_restart";

      const response = await post(this, event);

      expect(response.status).toBe(200);
      const user = await getUser(this.user.uid);
      expect(user.subscription.id).toBe(this.subscriptionId);
      expect(email.CLOSED).not.toHaveBeenCalled();
    });

    it("ignores a subscription the account has since replaced", async function () {
      this.ended.id = "sub_replaced";

      const event = deleted(this);
      event.data.object.id = "sub_replaced";

      const response = await post(this, event);

      expect(response.status).toBe(200);
      const user = await getUser(this.user.uid);
      expect(user.subscription.id).toBe(this.subscriptionId);
      expect(user.isDisabled).toBeFalsy();
      expect(email.CLOSED).not.toHaveBeenCalled();
    });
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

    this.stripeClient.subscriptions.retrieve.and.callFake(
      async (subscriptionId) => ({
        id: subscriptionId,
        customer: this.customerId,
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
    this.stripeClient.subscriptions.retrieve.and.callFake(async () => {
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
    expect(this.stripeClient.subscriptions.retrieve).toHaveBeenCalled();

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
    expect(this.stripeClient.subscriptions.retrieve).not.toHaveBeenCalled();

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
