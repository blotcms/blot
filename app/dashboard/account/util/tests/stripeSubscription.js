const checkStripeSubscription = require("../stripeSubscription");

describe("account Stripe subscription check", function () {
  const user = { subscription: { customer: "cus_1", id: "sub_1" } };

  const missing = () =>
    Object.assign(new Error("No such subscription"), {
      code: "resource_missing",
    });

  // A fake Stripe client: retrieve answers with `retrieve`, list with `list`
  function client({ retrieve = async () => ({}), list = async () => ({}) }) {
    return {
      subscriptions: {
        retrieve: jasmine.createSpy("retrieve").and.callFake(retrieve),
        list: jasmine.createSpy("list").and.callFake(list),
      },
    };
  }

  it("finds a subscription Stripe still has, without listing others", async function () {
    const stripe = client({
      retrieve: async () => ({
        id: "sub_1",
        customer: "cus_1",
        status: "active",
      }),
    });

    expect(await checkStripeSubscription(user, stripe)).toEqual({
      state: "found",
    });
    expect(stripe.subscriptions.retrieve).toHaveBeenCalledWith("sub_1", {
      expand: ["items.data.price.currency_options"],
    });
    expect(stripe.subscriptions.list).not.toHaveBeenCalled();
  });

  it("counts a cancelled subscription as gone, as the old API version did", async function () {
    const stripe = client({
      retrieve: async () => ({
        id: "sub_1",
        customer: "cus_1",
        status: "canceled",
      }),
      list: async () => ({ data: [] }),
    });

    expect(await checkStripeSubscription(user, stripe)).toEqual({
      state: "missing",
    });
  });

  it("counts another customer's subscription as gone", async function () {
    const stripe = client({
      retrieve: async () => ({
        id: "sub_1",
        customer: "cus_other",
        status: "active",
      }),
      list: async () => ({ data: [] }),
    });

    expect(await checkStripeSubscription(user, stripe)).toEqual({
      state: "missing",
    });
  });

  it("returns the customer's other active subscription when the stored one is gone", async function () {
    const other = { id: "sub_2", status: "active" };
    const stripe = client({
      retrieve: async () => {
        throw missing();
      },
      list: async () => ({ data: [other] }),
    });

    expect(await checkStripeSubscription(user, stripe)).toEqual({
      state: "replaced",
      subscription: other,
    });
    expect(stripe.subscriptions.list).toHaveBeenCalledWith({
      customer: "cus_1",
      status: "active",
      limit: 1,
    });
  });

  it("reports the subscription missing when nothing active replaces it", async function () {
    const stripe = client({
      retrieve: async () => {
        throw missing();
      },
      list: async () => ({ data: [] }),
    });

    expect(await checkStripeSubscription(user, stripe)).toEqual({
      state: "missing",
    });
  });

  it("reports it missing when the customer is gone too", async function () {
    const stripe = client({
      retrieve: async () => {
        throw missing();
      },
      list: async () => {
        throw missing();
      },
    });

    expect(await checkStripeSubscription(user, stripe)).toEqual({
      state: "missing",
    });
  });

  // An outage or a bad key must not look like a lapsed subscription
  it("throws any other Stripe error", async function () {
    const outage = Object.assign(new Error("Stripe is down"), {
      code: "api_connection_error",
    });
    const stripe = client({
      retrieve: async () => {
        throw outage;
      },
    });

    let error;
    try {
      await checkStripeSubscription(user, stripe);
    } catch (err) {
      error = err;
    }

    expect(error).toBe(outage);
    expect(stripe.subscriptions.list).not.toHaveBeenCalled();
  });

  it("does nothing for a user without a Stripe subscription", async function () {
    const stripe = client({});

    expect(await checkStripeSubscription({ subscription: {} }, stripe)).toEqual(
      { state: "none" }
    );
    expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
  });
});
