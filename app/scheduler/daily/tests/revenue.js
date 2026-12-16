const User = require("../../../models/user");
const revenue = require("../revenue");
const fs = require("fs");
const Mustache = require("mustache");

describe("scheduler/daily/revenue sites per customer", function () {
  let users;
  let originalPlan;

  function stripeUser(quantity, overrides = {}) {
    return Object.assign(
      {
        blogs: [],
        paypal: {},
        subscription: {
          status: "active",
          customer: "cus_test",
          plan: { amount: 500, interval: "month" },
          quantity,
        },
      },
      overrides
    );
  }

  const collect = () => revenue();

  beforeEach(function () {
    users = [];
    // The price list reads the legacy $5 plan's id from this variable
    originalPlan = process.env.BLOT_PAYPAL_MONTHLY_5;
    process.env.BLOT_PAYPAL_MONTHLY_5 = "P-TEST-MONTHLY-5";
    spyOn(User, "getAllIds").and.callFake(async () => users.map((_, i) => i));
    spyOn(User, "getById").and.callFake(async (id) => users[id]);
  });

  afterEach(function () {
    if (originalPlan === undefined) delete process.env.BLOT_PAYPAL_MONTHLY_5;
    else process.env.BLOT_PAYPAL_MONTHLY_5 = originalPlan;
  });

  it("averages subscribed sites across Stripe and PayPal customers, excluding inactive users", async function () {
    users = [
      stripeUser(1),
      stripeUser(2),
      {
        blogs: [],
        subscription: {},
        paypal: {
          status: "ACTIVE",
          plan_id: "P-TEST-MONTHLY-5",
          quantity: "2",
          billing_info: { next_billing_time: "2099-01-01T00:00:00Z" },
        },
      },
      stripeUser(100, { isDisabled: true }),
      stripeUser(100, { subscription: {} }),
      null,
    ];

    const result = await collect();
    expect(result.total_customers).toBe("3");
    expect(result.total_active_blogs).toBe("5");
    expect(result.sites_per_customer).toBe("1.7");
  });

  it("calculates before formatting site totals and renders the stat in the email", async function () {
    users = [stripeUser(1000), stripeUser(1001)];
    const result = await collect();
    const template = fs.readFileSync(
      __dirname + "/../../../helper/email/admin/DAILY_UPDATE.txt",
      "utf8"
    );

    expect(Mustache.render(template, result)).toContain(
      "Sites: 2,001, 2 customers, 1000.5 per customer"
    );
  });

  it("reports zero when there are no customers", async function () {
    expect((await collect()).sites_per_customer).toBe("0.0");
  });

  // A subscription to the multi-currency Price in another currency: its
  // plan carries the Price's USD amount, which must not be counted
  function priceUser(currency, quantity) {
    const price = {
      id: "price_monthly",
      lookup_key: "blot_monthly",
      currency: "usd",
      unit_amount: 600,
      recurring: { interval: "month" },
    };
    return stripeUser(quantity, {
      subscription: {
        status: "active",
        customer: "cus_" + currency,
        currency,
        quantity,
        plan: { id: "price_monthly", amount: 600, interval: "month" },
        items: { data: [{ quantity, price }] },
      },
    });
  }

  it("converts each currency to USD at the day's rates before adding up", async function () {
    // £5 a month for 2 sites; GBP at 0.85 a euro and USD at 1.10, so £1
    // is $1.2941...
    users = [stripeUser(1), priceUser("gbp", 2)];
    const getRates = jasmine
      .createSpy("getRates")
      .and.returnValue(
        Promise.resolve({ rates: { EUR: 1, USD: 1.1, GBP: 0.85 } })
      );

    const result = await revenue({ getRates });

    expect(getRates).toHaveBeenCalled();
    // $5 + £10 ($12.94) = $17.94 a month, $215.29 a year
    expect(result.annual_recurring_revenue).toBe("$215");
    expect(result.monthly_recurring_revenue).toBe("$17");
  });

  it("counts yen without a minor unit", async function () {
    // ¥1,100 at 160 yen a euro and 1.10 dollars: $7.5625
    users = [priceUser("jpy", 1)];
    const result = await revenue({
      getRates: async () => ({ rates: { EUR: 1, USD: 1.1, JPY: 160 } }),
    });
    expect(result.annual_recurring_revenue).toBe("$90");
  });

  it("falls back to the price list's ratios without rates", async function () {
    // €6 counts as $6, the USD price it stands for
    users = [priceUser("eur", 1)];
    spyOn(console, "log");
    const result = await revenue({
      getRates: async () => {
        throw new Error("offline");
      },
    });
    expect(result.annual_recurring_revenue).toBe("$72");
  });

  it("doesn't fetch rates when everyone pays in USD", async function () {
    users = [stripeUser(1)];
    const getRates = jasmine.createSpy("getRates");
    await revenue({ getRates });
    expect(getRates).not.toHaveBeenCalled();
  });
});
