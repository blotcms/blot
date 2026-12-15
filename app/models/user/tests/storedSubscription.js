describe("user subscription storage", function () {
  const User = require("models/user");

  global.test.user();

  it("stores the fields readers expect from a subscription in the current shape", async function () {
    await User.set(this.user.uid, {
      subscription: {
        id: "sub_stored",
        customer: "cus_stored_" + this.user.uid,
        status: "active",
        items: {
          data: [
            {
              id: "si_1",
              quantity: 2,
              current_period_start: 1000,
              current_period_end: 2000,
              plan: { id: "monthly_6", amount: 600, interval: "month" },
            },
          ],
        },
      },
    });

    const { subscription } = await User.getById(this.user.uid);

    expect(subscription.quantity).toBe(2);
    expect(subscription.current_period_end).toBe(2000);
    expect(subscription.plan.interval).toBe("month");
  });

  it("stores a subscription in today's shape as it is", async function () {
    const subscription = {
      id: "sub_stored",
      customer: "cus_stored_" + this.user.uid,
      status: "active",
      quantity: 1,
      current_period_end: 3000,
      plan: { id: "yearly_72", amount: 7200, interval: "year" },
    };

    await User.set(this.user.uid, { subscription });

    expect((await User.getById(this.user.uid)).subscription).toEqual(
      subscription
    );
  });
});
