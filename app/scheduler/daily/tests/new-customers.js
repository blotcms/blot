const { isNewCustomer } = require("../new-customers");

describe("scheduler/daily/new-customers isNewCustomer", function () {
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const cutoff = now - DAY;
  const hourAgo = now - 60 * 60 * 1000;
  const yearAgo = now - 365 * DAY;

  it("counts an account made today with a Stripe subscription", function () {
    const user = {
      created: hourAgo,
      subscription: { created: Math.floor(hourAgo / 1000) },
    };

    expect(isNewCustomer(user, cutoff)).toBe(true);
  });

  it("counts an account made today with a PayPal subscription", function () {
    const user = {
      created: hourAgo,
      paypal: { start_time: new Date(hourAgo).toISOString() },
    };

    expect(isNewCustomer(user, cutoff)).toBe(true);
  });

  it("skips an old account whose restarted PayPal subscription started today", function () {
    const user = {
      created: yearAgo,
      paypal: { start_time: new Date(hourAgo).toISOString() },
    };

    expect(isNewCustomer(user, cutoff)).toBe(false);
  });

  it("skips an account with no created time, made before it was recorded", function () {
    const user = { subscription: { created: Math.floor(hourAgo / 1000) } };

    expect(isNewCustomer(user, cutoff)).toBe(false);
  });

  it("skips an account made today with no subscription", function () {
    expect(isNewCustomer({ created: hourAgo }, cutoff)).toBe(false);
  });
});
