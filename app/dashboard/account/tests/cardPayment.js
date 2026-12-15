describe("card payments with 3D Secure", function () {
  const cardPayment = require("dashboard/account/util/cardPayment");
  const stripeClients = require("helper/stripe");

  const stored = { id: "sub_1", customer: "cus_1", status: "active" };

  function intent(status, extra) {
    return Object.assign(
      { id: "pi_1", object: "payment_intent", client_secret: "pi_1_secret" },
      { status: status, customer: "cus_1" },
      extra
    );
  }

  // An invoice whose payments name a PaymentIntent, an id or expanded
  function payments(paymentIntent) {
    return {
      payments: {
        data: [
          {
            is_default: true,
            status: "open",
            payment: { type: "payment_intent", payment_intent: paymentIntent },
          },
        ],
      },
    };
  }

  function fakeStripe() {
    return {
      subscriptions: {
        create: jasmine.createSpy("subscriptions.create"),
        retrieve: jasmine.createSpy("subscriptions.retrieve"),
        list: jasmine.createSpy("subscriptions.list"),
        cancel: jasmine
          .createSpy("subscriptions.cancel")
          .and.returnValue(Promise.resolve({})),
      },
      customers: {
        del: jasmine
          .createSpy("customers.del")
          .and.returnValue(Promise.resolve({})),
      },
      invoices: {
        list: jasmine.createSpy("invoices.list"),
        pay: jasmine.createSpy("invoices.pay"),
        retrieve: jasmine.createSpy("invoices.retrieve"),
      },
      paymentIntents: {
        retrieve: jasmine.createSpy("paymentIntents.retrieve"),
      },
      setupIntents: { create: jasmine.createSpy("setupIntents.create") },
    };
  }

  function request() {
    return { session: {}, originalUrl: "/sites/sign-up" };
  }

  function response() {
    return { render: jasmine.createSpy("render") };
  }

  // Jasmine 3.3 has no toBeRejectedWithError
  async function rejection(promise) {
    try {
      await promise;
    } catch (err) {
      return err;
    }
    throw new Error("Expected a rejection");
  }

  beforeEach(function () {
    this.stripe = fakeStripe();
    // Reads the subscription once it is paid, to store it
    this.stripe.subscriptions.retrieve.and.returnValue(Promise.resolve(stored));
    stripeClients._set({ client: this.stripe });
  });

  afterEach(function () {
    stripeClients._set({ client: null });
  });

  function start(req, res) {
    return cardPayment.startSubscription(req, res, {
      flow: "sign-up",
      customer: "cus_1",
      newCustomer: true,
      plan: "monthly_6",
      quantity: 1,
      paymentMethod: "pm_1",
      keep: { email: "a@example.com" },
    });
  }

  it("starts a subscription the bank accepts without 3D Secure", async function () {
    this.stripe.subscriptions.create.and.returnValue(
      Promise.resolve({
        id: "sub_1",
        status: "active",
        latest_invoice: { payment_intent: intent("succeeded") },
      })
    );

    const req = request();
    const res = response();

    expect(await start(req, res)).toEqual(stored);
    expect(res.render).not.toHaveBeenCalled();
    expect(req.session.pendingSubscription).toBeUndefined();

    const params = this.stripe.subscriptions.create.calls.argsFor(0)[0];
    expect(params.payment_behavior).toEqual("allow_incomplete");
    expect(params.default_payment_method).toEqual("pm_1");
    // No currency given: the Price or Plan's own, as before
    expect("currency" in params).toBe(false);
  });

  it("charges the currency it is given, not the Price's default USD", async function () {
    this.stripe.subscriptions.create.and.returnValue(
      Promise.resolve({
        id: "sub_1",
        status: "active",
        latest_invoice: { payment_intent: intent("succeeded") },
      })
    );

    await cardPayment.startSubscription(request(), response(), {
      flow: "sign-up",
      customer: "cus_1",
      newCustomer: true,
      plan: "price_monthly",
      currency: "eur",
      quantity: 1,
      paymentMethod: "pm_1",
    });

    const params = this.stripe.subscriptions.create.calls.argsFor(0)[0];
    expect(params.currency).toBe("eur");
    expect(params.items).toEqual([{ price: "price_monthly", quantity: 1 }]);
  });

  it("asks for 3D Secure when the bank wants it, then finishes", async function () {
    this.stripe.subscriptions.create.and.returnValue(
      Promise.resolve({
        id: "sub_1",
        status: "incomplete",
        // The invoice's payments name the PaymentIntent, read on its own
        latest_invoice: payments("pi_1"),
      })
    );
    this.stripe.paymentIntents.retrieve.and.returnValue(
      Promise.resolve(intent("requires_action"))
    );

    const req = request();
    const res = response();

    expect(await start(req, res)).toBeNull();
    expect(this.stripe.paymentIntents.retrieve).toHaveBeenCalledWith("pi_1");
    expect(
      this.stripe.subscriptions.create.calls.argsFor(0)[0].billing_mode
    ).toEqual({ type: "classic" });

    const [view, locals] = res.render.calls.argsFor(0);
    expect(view).toEqual("dashboard/account/confirm-payment");
    expect(locals.clientSecret).toEqual("pi_1_secret");
    expect(locals.intentType).toEqual("payment");
    expect(locals.action).toEqual("/sites/sign-up");
    expect(req.session.pendingSubscription.keep.email).toEqual("a@example.com");

    this.stripe.paymentIntents.retrieve.and.returnValue(
      Promise.resolve(intent("succeeded"))
    );

    expect(
      await cardPayment.finishSubscription(req, "sign-up", "pi_1")
    ).toEqual(stored);
    expect(req.session.pendingSubscription).toBeUndefined();
    expect(this.stripe.subscriptions.cancel).not.toHaveBeenCalled();
  });

  it("discards the subscription and new customer when 3D Secure fails", async function () {
    const req = request();
    req.session.pendingSubscription = {
      flow: "sign-up",
      customer: "cus_1",
      subscription: "sub_1",
      newCustomer: true,
      keep: {},
    };

    this.stripe.paymentIntents.retrieve.and.returnValue(
      Promise.resolve(
        intent("requires_payment_method", {
          last_payment_error: {
            type: "invalid_request_error",
            code: "payment_intent_authentication_failure",
            message:
              "The provided PaymentMethod has failed authentication. You can provide payment_method_data or a new PaymentMethod to attempt to fulfill this PaymentIntent again.",
          },
        })
      )
    );

    // In words for the person paying, not Stripe's for developers
    expect(
      (await rejection(cardPayment.finishSubscription(req, "sign-up", "pi_1")))
        .message
    ).toEqual(
      "Your bank didn't confirm the payment. Try again, or use another card."
    );

    expect(this.stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_1");
    expect(this.stripe.customers.del).toHaveBeenCalledWith("cus_1");
  });

  it("discards an unpaid payment the session abandoned", async function () {
    this.stripe.subscriptions.create.and.returnValue(
      Promise.resolve({
        id: "sub_2",
        status: "active",
        latest_invoice: { payment_intent: intent("succeeded") },
      })
    );
    // The abandoned subscription is still unpaid; the new one is paid
    this.stripe.subscriptions.retrieve.and.callFake(async (id) =>
      id === "sub_old"
        ? { id: "sub_old", customer: "cus_old", status: "incomplete" }
        : { id: id, customer: "cus_1", status: "active" }
    );

    const req = request();
    req.session.pendingSubscription = {
      flow: "sign-up",
      customer: "cus_old",
      subscription: "sub_old",
      newCustomer: true,
      keep: {},
    };

    await start(req, response());

    expect(this.stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_old");
    expect(this.stripe.customers.del).toHaveBeenCalledWith("cus_old");
    expect(this.stripe.subscriptions.create).toHaveBeenCalled();
    expect(req.session.pendingSubscription).toBeUndefined();
  });

  it("resumes an abandoned payment the customer paid, instead of charging again", async function () {
    const paid = { id: "sub_old", customer: "cus_old", status: "active" };
    this.stripe.subscriptions.retrieve.and.returnValue(Promise.resolve(paid));

    const req = request();
    req.session.pendingSubscription = {
      flow: "sign-up",
      customer: "cus_old",
      subscription: "sub_old",
      newCustomer: true,
      keep: {},
    };

    // start() names cus_1, the customer this second attempt made
    expect(await start(req, response())).toEqual(paid);

    expect(this.stripe.subscriptions.create).not.toHaveBeenCalled();
    expect(this.stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(this.stripe.customers.del).toHaveBeenCalledWith("cus_1");
    expect(this.stripe.customers.del).not.toHaveBeenCalledWith("cus_old");
    expect(this.stripe.subscriptions.retrieve).toHaveBeenCalledWith("sub_old");
  });

  it("sends the same form twice as one subscription", async function () {
    this.stripe.subscriptions.create.and.returnValue(
      Promise.resolve({ id: "sub_1", status: "active", latest_invoice: {} })
    );

    const options = {
      flow: "sign-up",
      customer: "cus_1",
      newCustomer: true,
      plan: "monthly_6",
      quantity: 1,
      paymentMethod: "pm_1",
      idempotencyKey: "sign-up-subscription-pm_1",
      keep: {},
    };

    // The second request saw the first's payment waiting in the session,
    // not yet paid when it looked
    let reads = 0;
    this.stripe.subscriptions.retrieve.and.callFake(async () =>
      reads++
        ? stored
        : { id: "sub_1", customer: "cus_1", status: "incomplete" }
    );

    const req = request();
    req.session.pendingSubscription = {
      flow: "sign-up",
      customer: "cus_1",
      subscription: "sub_1",
      newCustomer: true,
      idempotencyKey: "sign-up-subscription-pm_1",
      keep: {},
    };

    expect(
      await cardPayment.startSubscription(req, response(), options)
    ).toEqual(stored);

    // Not discarded as abandoned: Stripe answers the create with the same
    // subscription, because of the key
    expect(this.stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(this.stripe.customers.del).not.toHaveBeenCalled();
    expect(this.stripe.subscriptions.create.calls.argsFor(0)[1]).toEqual({
      idempotencyKey: "sign-up-subscription-pm_1",
    });
  });

  it("finishes a resent payment whose 3D Secure was confirmed since, rather than discarding it", async function () {
    // Stripe replays the first create: incomplete, waiting on 3D Secure
    this.stripe.subscriptions.create.and.returnValue(
      Promise.resolve({
        id: "sub_1",
        status: "incomplete",
        latest_invoice: payments("pi_1"),
      })
    );
    // which the customer has since confirmed
    this.stripe.paymentIntents.retrieve.and.returnValue(
      Promise.resolve(intent("succeeded"))
    );
    this.stripe.subscriptions.retrieve.and.returnValue(
      Promise.resolve({ id: "sub_1", customer: "cus_1", status: "active" })
    );

    const req = request();
    req.session.pendingSubscription = {
      flow: "sign-up",
      customer: "cus_1",
      subscription: "sub_1",
      newCustomer: true,
      idempotencyKey: "sign-up-subscription-pm_1",
      keep: {},
    };

    const result = await cardPayment.startSubscription(req, response(), {
      flow: "sign-up",
      customer: "cus_1",
      newCustomer: true,
      plan: "monthly_6",
      quantity: 1,
      paymentMethod: "pm_1",
      idempotencyKey: "sign-up-subscription-pm_1",
      keep: {},
    });

    expect(result.status).toEqual("active");
    expect(this.stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(this.stripe.customers.del).not.toHaveBeenCalled();
    expect(req.session.pendingSubscription).toBeUndefined();
  });

  it("never discards a replayed subscription whose payment has succeeded", async function () {
    this.stripe.subscriptions.create.and.returnValue(
      Promise.resolve({
        id: "sub_1",
        status: "incomplete",
        latest_invoice: payments("pi_1"),
      })
    );
    this.stripe.paymentIntents.retrieve.and.returnValue(
      Promise.resolve(intent("succeeded"))
    );

    expect(await start(request(), response())).toEqual(stored);
    expect(this.stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(this.stripe.customers.del).not.toHaveBeenCalled();
  });

  it("keeps the customer when the create fails without saying whether Stripe made it", async function () {
    const dropped = new Error("Connection reset");
    dropped.type = "StripeConnectionError";
    this.stripe.subscriptions.create.and.callFake(async () => {
      throw dropped;
    });

    const req = request();
    expect(await rejection(start(req, response()))).toBe(dropped);

    expect(this.stripe.customers.del).not.toHaveBeenCalled();
    expect(req.session.pendingSubscription.customer).toEqual("cus_1");
    expect(req.session.pendingSubscription.subscription).toBeUndefined();
  });

  it("finds and resumes the subscription a dropped create made, if it was paid", async function () {
    const paid = { id: "sub_old", customer: "cus_old", status: "active" };
    this.stripe.subscriptions.list.and.returnValue(
      Promise.resolve({ data: [paid] })
    );
    this.stripe.subscriptions.retrieve.and.returnValue(Promise.resolve(paid));

    const req = request();
    req.session.pendingSubscription = {
      flow: "sign-up",
      customer: "cus_old",
      newCustomer: true,
      keep: {},
    };

    expect(await start(req, response())).toEqual(paid);
    expect(this.stripe.subscriptions.create).not.toHaveBeenCalled();
    expect(this.stripe.customers.del).not.toHaveBeenCalledWith("cus_old");
  });

  it("resumes an abandoned payment whose 3D Secure succeeded before Stripe marked it active", async function () {
    let reads = 0;
    this.stripe.subscriptions.retrieve.and.callFake(async () =>
      reads++
        ? { id: "sub_old", customer: "cus_old", status: "active" }
        : {
            id: "sub_old",
            customer: "cus_old",
            status: "incomplete",
            latest_invoice: "in_1",
          }
    );
    this.stripe.invoices.retrieve.and.returnValue(
      Promise.resolve(payments(intent("succeeded")))
    );

    const req = request();
    req.session.pendingSubscription = {
      flow: "sign-up",
      customer: "cus_old",
      subscription: "sub_old",
      newCustomer: true,
      keep: {},
    };

    const result = await start(req, response());

    expect(result.status).toEqual("active");
    expect(this.stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(this.stripe.subscriptions.create).not.toHaveBeenCalled();
  });

  it("keeps an abandoned payment when Stripe can't say whether it was paid", async function () {
    this.stripe.subscriptions.retrieve.and.returnValue(
      Promise.reject(new Error("Request timed out"))
    );

    const abandoned = {
      flow: "sign-up",
      customer: "cus_old",
      subscription: "sub_old",
      newCustomer: true,
      keep: {},
    };
    const req = request();
    req.session.pendingSubscription = abandoned;

    await rejection(start(req, response()));

    expect(this.stripe.subscriptions.create).not.toHaveBeenCalled();
    expect(req.session.pendingSubscription).toBe(abandoned);
  });

  it("keeps a payment the bank accepted until its subscription is read", async function () {
    this.stripe.subscriptions.create.and.returnValue(
      Promise.resolve({
        id: "sub_1",
        status: "active",
        latest_invoice: { payment_intent: intent("succeeded") },
      })
    );
    this.stripe.subscriptions.retrieve.and.returnValue(
      Promise.reject(new Error("Request timed out"))
    );

    const req = request();
    await rejection(start(req, response()));

    expect(req.session.pendingSubscription.subscription).toEqual("sub_1");
    expect(this.stripe.subscriptions.cancel).not.toHaveBeenCalled();
  });

  it("keeps a resent payment found paid until its subscription is read", async function () {
    // The first read finds it paid; reading it to store fails
    let reads = 0;
    this.stripe.subscriptions.retrieve.and.callFake(async () => {
      if (reads++) throw new Error("Request timed out");
      return { id: "sub_1", customer: "cus_1", status: "active" };
    });

    const pending = {
      flow: "sign-up",
      customer: "cus_1",
      subscription: "sub_1",
      newCustomer: true,
      idempotencyKey: "sign-up-subscription-pm_1",
      keep: {},
    };
    const req = request();
    req.session.pendingSubscription = pending;

    await rejection(
      cardPayment.startSubscription(req, response(), {
        flow: "sign-up",
        customer: "cus_1",
        newCustomer: true,
        plan: "monthly_6",
        quantity: 1,
        paymentMethod: "pm_1",
        idempotencyKey: "sign-up-subscription-pm_1",
        keep: {},
      })
    );

    // Still there, so the next try finds this payment, not a new one
    expect(req.session.pendingSubscription).toEqual(pending);
    expect(this.stripe.subscriptions.create).not.toHaveBeenCalled();
  });

  it("keeps a pending payment until its subscription is read", async function () {
    const pending = {
      flow: "sign-up",
      customer: "cus_1",
      subscription: "sub_1",
      newCustomer: true,
      keep: {},
    };
    const req = request();
    req.session.pendingSubscription = pending;

    this.stripe.paymentIntents.retrieve.and.returnValue(
      Promise.resolve(intent("succeeded"))
    );
    this.stripe.subscriptions.retrieve.and.returnValue(
      Promise.reject(new Error("Request timed out"))
    );

    await rejection(cardPayment.finishSubscription(req, "sign-up", "pi_1"));
    expect(req.session.pendingSubscription).toBe(pending);
    expect(this.stripe.subscriptions.cancel).not.toHaveBeenCalled();
  });

  it("keeps a pending payment whose status Stripe couldn't report", async function () {
    const pending = {
      flow: "sign-up",
      customer: "cus_1",
      subscription: "sub_1",
      newCustomer: true,
      keep: {},
    };
    const req = request();
    req.session.pendingSubscription = pending;

    this.stripe.paymentIntents.retrieve.and.returnValue(
      Promise.reject(new Error("Request timed out"))
    );

    await rejection(cardPayment.finishSubscription(req, "sign-up", "pi_1"));
    expect(this.stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(this.stripe.customers.del).not.toHaveBeenCalled();
    expect(req.session.pendingSubscription).toBe(pending);

    this.stripe.paymentIntents.retrieve.and.returnValue(
      Promise.resolve(intent("succeeded"))
    );

    expect(
      await cardPayment.finishSubscription(req, "sign-up", "pi_1")
    ).toEqual(stored);
  });

  it("won't finish with another customer's payment", async function () {
    const req = request();
    req.session.pendingSubscription = {
      flow: "restart",
      customer: "cus_1",
      subscription: "sub_1",
      newCustomer: false,
      keep: {},
    };

    this.stripe.paymentIntents.retrieve.and.returnValue(
      Promise.resolve(intent("succeeded", { customer: "cus_other" }))
    );

    await rejection(cardPayment.finishSubscription(req, "restart", "pi_1"));
    expect(this.stripe.subscriptions.retrieve).not.toHaveBeenCalled();
    expect(this.stripe.customers.del).not.toHaveBeenCalled();
  });

  it("won't finish a payment started by another form", async function () {
    const req = request();
    req.session.pendingSubscription = { flow: "create", customer: "cus_1" };

    await rejection(cardPayment.finishSubscription(req, "sign-up", "pi_1"));
    expect(this.stripe.paymentIntents.retrieve).not.toHaveBeenCalled();
  });

  it("discards a subscription whose first payment is declined", async function () {
    this.stripe.subscriptions.create.and.returnValue(
      Promise.resolve({
        id: "sub_1",
        status: "incomplete",
        latest_invoice: {
          payment_intent: intent("requires_payment_method", {
            last_payment_error: {
              type: "card_error",
              code: "card_declined",
              message: "Your card has insufficient funds.",
            },
          }),
        },
      })
    );

    const err = await rejection(start(request(), response()));
    expect(err.message).toMatch(/insufficient funds/);
    expect(this.stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_1");
    expect(this.stripe.customers.del).toHaveBeenCalledWith("cus_1");
  });

  it("pays overdue invoices on-session, oldest first", async function () {
    this.stripe.invoices.list.and.returnValue(
      Promise.resolve({
        data: [
          { id: "in_new", status: "open" },
          { id: "in_paid", status: "paid" },
          { id: "in_void", status: "void" },
          { id: "in_old", status: "open" },
        ],
      })
    );
    this.stripe.invoices.pay.and.returnValue(Promise.resolve({ paid: true }));

    expect(await cardPayment.payUnpaidInvoices("cus_1", "pm_1")).toBeNull();

    expect(this.stripe.invoices.pay.calls.allArgs()).toEqual([
      ["in_old", { off_session: false, payment_method: "pm_1" }],
      ["in_new", { off_session: false, payment_method: "pm_1" }],
    ]);
  });

  it("leaves an overdue invoice whose payment is under way", async function () {
    this.stripe.invoices.list.and.returnValue(
      Promise.resolve({
        data: [
          {
            id: "in_1",
            status: "open",
            payments: {
              data: [{ is_default: true, payment: { payment_intent: "pi_1" } }],
            },
          },
        ],
      })
    );
    this.stripe.paymentIntents.retrieve.and.returnValue(
      Promise.resolve({ id: "pi_1", status: "processing" })
    );

    expect(await cardPayment.payUnpaidInvoices("cus_1", "pm_1")).toBeNull();

    expect(this.stripe.invoices.list).toHaveBeenCalledWith({
      customer: "cus_1",
      limit: 100,
      expand: ["data.payments"],
    });
    expect(this.stripe.paymentIntents.retrieve).toHaveBeenCalledWith("pi_1");
    expect(this.stripe.invoices.pay).not.toHaveBeenCalled();
  });

  it("pays overdue invoices with the card on file when no card is given", async function () {
    this.stripe.invoices.list.and.returnValue(
      Promise.resolve({ data: [{ id: "in_1", paid: false, status: "open" }] })
    );
    this.stripe.invoices.pay.and.returnValue(Promise.resolve({ paid: true }));

    expect(await cardPayment.payUnpaidInvoices("cus_1")).toBeNull();

    expect(this.stripe.invoices.pay.calls.allArgs()).toEqual([
      ["in_1", { off_session: false }],
    ]);
  });

  it("stops at an overdue invoice that needs 3D Secure", async function () {
    this.stripe.invoices.list.and.returnValue(
      Promise.resolve({ data: [{ id: "in_1", paid: false, status: "open" }] })
    );

    const err = new Error("This payment requires additional user action");
    err.code = "invoice_payment_intent_requires_action";
    this.stripe.invoices.pay.and.returnValue(Promise.reject(err));
    this.stripe.invoices.retrieve.and.returnValue(
      Promise.resolve(payments(intent("requires_action")))
    );

    const result = await cardPayment.payUnpaidInvoices("cus_1", "pm_1");

    expect(result.id).toEqual("pi_1");
    expect(this.stripe.invoices.retrieve).toHaveBeenCalledWith("in_1", {
      expand: ["payments.data.payment.payment_intent"],
    });
  });

  it("saves a card for renewals through a SetupIntent", async function () {
    this.stripe.setupIntents.create.and.returnValue(
      Promise.resolve({
        id: "seti_1",
        object: "setup_intent",
        status: "requires_action",
        client_secret: "seti_1_secret",
      })
    );

    const result = await cardPayment.setupCard("cus_1", "pm_1");

    expect(result.id).toEqual("seti_1");
    expect(this.stripe.setupIntents.create).toHaveBeenCalledWith({
      customer: "cus_1",
      payment_method: "pm_1",
      automatic_payment_methods: { enabled: true, allow_redirects: "never" },
      usage: "off_session",
      confirm: true,
    });
  });

  it("only accepts PaymentMethod ids from the card form", function () {
    expect(cardPayment.paymentMethodFrom({ paymentMethod: "pm_1" })).toEqual(
      "pm_1"
    );
    expect(() =>
      cardPayment.paymentMethodFrom({ paymentMethod: "tok_1" })
    ).toThrow();
    expect(() => cardPayment.paymentMethodFrom({})).toThrow();
    expect(cardPayment.returnedIntent({ intent: "pi_1" }, "pi_")).toEqual(
      "pi_1"
    );
    expect(cardPayment.returnedIntent({ intent: "seti_1" }, "pi_")).toBeNull();
  });
});
