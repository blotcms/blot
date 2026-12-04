const CreateSite = require("dashboard/account/create-site");
const User = require("models/user");
const stripe = require("helper/stripe");

// The step of the create-site POST that changes the Stripe subscription
function updateSubscription() {
  for (const layer of CreateSite.stack) {
    if (!layer.route) continue;
    const step = layer.route.stack.find(
      (step) => step.method === "post" && step.name === "updateSubscription"
    );
    if (step) return step.handle;
  }
}

function run(user) {
  return new Promise((resolve) => {
    updateSubscription()({ user }, {}, resolve);
  });
}

describe("create site subscription change", function () {
  beforeEach(function () {
    this.update = jasmine
      .createSpy("subscriptions.update")
      .and.callFake(async (id) => ({ id, status: "active" }));
    stripe._set({ client: { subscriptions: { update: this.update } } });
    spyOn(User, "set").and.returnValue(Promise.resolve());
  });

  afterEach(function () {
    stripe._set({ client: null });
  });

  const user = (subscription, blogs) => ({
    uid: "uid",
    blogs,
    paypal: {},
    subscription: Object.assign(
      { id: "sub_1", customer: "cus_1", status: "active", quantity: 1 },
      subscription
    ),
  });

  it("restarts a subscription set to cancel", async function () {
    const err = await run(user({ cancel_at_period_end: true }, ["blog_1"]));

    expect(err).toBeUndefined();
    expect(this.update).toHaveBeenCalledWith("sub_1", {
      quantity: 2,
      cancel_at_period_end: false,
      proration_behavior: "none",
    });
  });

  it("restarts it even for the first site, which costs nothing more", async function () {
    await run(user({ cancel_at_period_end: true }, []));

    expect(this.update).toHaveBeenCalledWith("sub_1", {
      quantity: 1,
      cancel_at_period_end: false,
      proration_behavior: "none",
    });
  });

  it("only changes the quantity of a subscription that isn't cancelling", async function () {
    await run(user({ cancel_at_period_end: false }, ["blog_1"]));

    expect(this.update).toHaveBeenCalledWith("sub_1", {
      quantity: 2,
      proration_behavior: "none",
    });
  });

  it("leaves the first site of a subscription that isn't cancelling alone", async function () {
    await run(user({}, []));

    expect(this.update).not.toHaveBeenCalled();
  });
});
