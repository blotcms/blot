describe("backfill-subscriptions", function () {
  const User = require("../../../app/models/user");
  const stripe = require("../../../app/helper/stripe");
  const backfill = require("../backfill-subscriptions");

  global.test.user();

  // As the account's default API version (2011-11-17) stores it
  const stored = (customer) => ({
    id: "sub_backfill",
    object: "subscription",
    customer,
    status: "active",
    quantity: 2,
    current_period_start: 1000,
    current_period_end: 2000,
    plan: { id: "monthly_6", amount: 600, interval: "month" },
  });

  // As 2026-11-18.endive returns the same subscription
  const current = (customer, changes = {}) => ({
    id: "sub_backfill",
    object: "subscription",
    customer,
    status: "active",
    cancel_at_period_end: false,
    plan: { id: "monthly_6", amount: 600, interval: "month" },
    quantity: changes.quantity || 2,
    items: {
      data: [
        {
          id: "si_1",
          quantity: changes.quantity || 2,
          current_period_start: 1000,
          current_period_end: 2000,
          plan: { id: "monthly_6", amount: 600, interval: "month" },
        },
      ],
    },
  });

  beforeEach(async function () {
    this.customer = "cus_backfill_" + this.user.uid;
    await User.set(this.user.uid, { subscription: stored(this.customer) });

    this.latest = current(this.customer);
    this.retrieve = jasmine.createSpy("retrieve").and.callFake(async (id) => {
      if (id === "sub_backfill") return this.latest;
      const err = new Error("No such subscription");
      err.code = "resource_missing";
      throw err;
    });
    stripe._set({ client: { subscriptions: { retrieve: this.retrieve } } });

    this.lines = [];
    this.run = (options) =>
      backfill(
        Object.assign(
          { pause: 0, log: (...line) => this.lines.push(line.join(" ")) },
          options
        )
      );
  });

  afterEach(function () {
    stripe._set({ client: null });
  });

  it("writes nothing on a dry run", async function () {
    const totals = await this.run();

    expect(totals.reshaped).toBe(1);
    expect(totals.written).toBe(0);
    expect((await User.getById(this.user.uid)).subscription).toEqual(
      stored(this.customer)
    );
  });

  it("stores the current shape with --apply, and only once", async function () {
    const totals = await this.run({ apply: true });

    expect(totals.written).toBe(1);
    expect(totals.changed).toBe(0);

    const { subscription } = await User.getById(this.user.uid);

    expect(subscription.items.data[0].id).toBe("si_1");
    expect(subscription.current_period_end).toBe(2000);
    expect(subscription.quantity).toBe(2);

    const again = await this.run({ apply: true });

    expect(again.written).toBe(0);
    expect(again.unchanged).toBe(1);
  });

  it("prints a change beyond the shape", async function () {
    this.latest = current(this.customer, { quantity: 3 });

    const totals = await this.run();

    expect(totals.changed).toBe(1);
    expect(this.lines.join("\n")).toContain('"quantity":[2,3]');
  });

  it("leaves a subscription that ended at Stripe alone", async function () {
    this.latest = Object.assign(current(this.customer), {
      status: "canceled",
    });

    const totals = await this.run({ apply: true });

    expect(totals.written).toBe(0);
    expect((await User.getById(this.user.uid)).subscription.status).toBe(
      "active"
    );
    expect(this.lines).toContain(
      this.user.uid +
        " sub_backfill ended or missing at Stripe, stored as active"
    );
  });
});
