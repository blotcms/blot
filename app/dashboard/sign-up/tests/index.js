// Sign up's payment step: the guards that keep a customer from being
// charged twice, and errors that send people back to a form they can use
describe("sign up", function () {
  const express = require("express");
  const signup = require("dashboard/sign-up");
  const cardPayment = require("dashboard/account/util/cardPayment");
  const User = require("models/user");

  // Runs the sign-up router on a request as the dashboard would, mounted at
  // /sites/sign-up, and resolves once it redirects or renders
  function run({ method = "GET", url = "/", session = {}, body = {} }) {
    return new Promise((resolve, reject) => {
      const req = Object.create(express.request);
      // Express's own getters for these, which read the app's settings
      const own = {
        method,
        url,
        originalUrl: "/sites/sign-up" + url,
        baseUrl: "/sites/sign-up",
        query: Object.fromEntries(new URL(url, "https://blot.im").searchParams),
        headers: {},
        // Express's own ip getter needs the app's settings, which this
        // request has none of; the currency is suggested from it
        ip: "203.0.113.1",
        session,
        body,
      };
      for (const [name, value] of Object.entries(own))
        Object.defineProperty(req, name, { value, writable: true });

      const res = {
        locals: {},
        header() {},
        cookie() {},
        redirect: (to) => resolve({ redirect: to, req, res }),
        render: (view) => resolve({ render: view, req, res }),
      };

      signup.handle(req, res, (err) =>
        reject(err || new Error("Fell through the sign-up router"))
      );
    });
  }

  beforeEach(function () {
    spyOn(User, "getByEmail").and.returnValue(Promise.resolve(null));
    spyOn(cardPayment, "createCustomer");
    spyOn(cardPayment, "startSubscription");
    // The Price for the form's currency, which would ask Stripe
    spyOn(require("helper/stripe"), "priceFor").and.returnValue(
      Promise.resolve("price_1")
    );
  });

  it("doesn't charge again once this session has paid", async function () {
    const session = {
      email: "a@example.com",
      subscription: { id: "sub_1", customer: "cus_1" },
    };

    const { redirect } = await run({
      method: "POST",
      session,
      body: { email: "a@example.com", paymentMethod: "pm_2" },
    });

    expect(redirect).toEqual("/sites/sign-up/create-account");
    expect(cardPayment.createCustomer).not.toHaveBeenCalled();
    expect(cardPayment.startSubscription).not.toHaveBeenCalled();
  });

  it("keys the customer and subscription on the card, so a form sent twice charges once", async function () {
    cardPayment.createCustomer.and.returnValue(
      Promise.resolve({ id: "cus_1" })
    );
    cardPayment.startSubscription.and.returnValue(
      Promise.resolve({ id: "sub_1", customer: "cus_1", status: "active" })
    );

    const { redirect, req } = await run({
      method: "POST",
      body: { email: "A@example.com ", paymentMethod: "pm_1" },
    });

    expect(redirect).toEqual("/sites/sign-up/create-account");
    expect(req.session.email).toEqual("a@example.com");
    expect(cardPayment.createCustomer).toHaveBeenCalledWith(
      "a@example.com",
      "pm_1",
      { idempotencyKey: "sign-up-customer-pm_1" }
    );
    expect(
      cardPayment.startSubscription.calls.argsFor(0)[2].idempotencyKey
    ).toEqual("sign-up-subscription-pm_1");
  });

  it("sends a refused card back to the form with Stripe's words and the email", async function () {
    const refused = new Error("[req_123] Your card has insufficient funds.");
    refused.type = "StripeCardError";
    refused.raw = { message: "Your card has insufficient funds." };
    cardPayment.createCustomer.and.callFake(async () => {
      throw refused;
    });

    const { redirect, req } = await run({
      method: "POST",
      body: { email: "a@example.com", paymentMethod: "pm_1" },
    });

    expect(redirect).toEqual("/sites/sign-up?error");
    expect(req.session.signUpError).toEqual(
      "Your card has insufficient funds."
    );
    expect(req.session.signUpEmail).toEqual("a@example.com");
  });

  it("counts a refused card as declined, and a Stripe outage as a failure", async function () {
    const events = require("dashboard/sign-up/events");
    spyOn(events, "declined");
    spyOn(events, "failed");

    const refused = new Error("Your card was declined.");
    refused.type = "StripeCardError";
    cardPayment.createCustomer.and.callFake(async () => {
      throw refused;
    });

    await run({
      method: "POST",
      body: { email: "a@example.com", paymentMethod: "pm_1" },
    });

    expect(events.declined).toHaveBeenCalledTimes(1);
    expect(events.failed).not.toHaveBeenCalled();

    const outage = new Error("Stripe is down");
    outage.type = "StripeAPIError";
    cardPayment.createCustomer.and.callFake(async () => {
      throw outage;
    });

    const { req } = await run({
      method: "POST",
      body: { email: "a@example.com", paymentMethod: "pm_2" },
    });

    expect(events.declined).toHaveBeenCalledTimes(1);
    expect(events.failed).toHaveBeenCalledWith(outage, {
      step: "payment",
      email: "a@example.com",
    });
    expect(req.session.signUpError).toMatch(/won't be charged twice/);
  });

  it("emails the maintainer about the first failure in an hour, and counts every one", async function () {
    const events = require("dashboard/sign-up/events");
    const client = require("models/client");
    const email = require("helper/email");
    spyOn(email, "SIGN_UP_FAILED").and.returnValue(Promise.resolve());

    await client.del([events.ALERTED_KEY, events.hourKey(Date.now())]);
    const before = await events.totals(1);

    await events.failed(new Error("first"), { step: "payment" });
    await events.failed(new Error("second"), { step: "payment" });

    expect(email.SIGN_UP_FAILED).toHaveBeenCalledTimes(1);
    expect(email.SIGN_UP_FAILED.calls.argsFor(0)[1].message).toEqual("first");
    expect((await events.totals(1)).failed).toEqual(before.failed + 2);

    await client.del([events.ALERTED_KEY, events.hourKey(Date.now())]);
  });

  it("sends PayPal's errors to the form with PayPal chosen, not back to PayPal", async function () {
    // A subscription that already has an account, so nothing asks PayPal
    spyOn(User, "getByPayPalSubscriptionId").and.returnValue(
      Promise.resolve({ uid: "user_1" })
    );

    const { redirect, req } = await run({ url: "/paypal?subscriptionID=I-1" });

    expect(redirect).toEqual("/sites/sign-up/paypal?error");
    expect(req.session.signUpError).toMatch(/already has a Blot account/);
  });

  it("opens the form with PayPal chosen at /paypal", async function () {
    const config = require("config");
    const key = config.stripe.key;
    config.stripe.key = config.stripe.key || "pk_test_spec";

    try {
      const { render, res } = await run({ url: "/paypal" });
      expect(render).toEqual("dashboard/sign-up");
      expect(res.locals.paypalChosen).toEqual(!!res.locals.paypal_plan);
    } finally {
      config.stripe.key = key;
    }
  });

  it("shows only an error this session was sent, never one from the address", async function () {
    const session = {
      email: "a@example.com",
      subscription: { id: "sub_1", customer: "cus_1" },
    };

    const { render, res } = await run({
      url: "/create-account?error=Call+us+on+0800",
      session,
    });

    expect(render).toEqual("dashboard/sign-up/password");
    expect(res.locals.error).toBeUndefined();
  });
});
