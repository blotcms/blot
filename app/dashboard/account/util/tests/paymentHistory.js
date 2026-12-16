const paymentHistory = require("../paymentHistory");

describe("payment history", function () {
  function transaction(id, time) {
    return {
      id,
      status: "COMPLETED",
      time,
      amount_with_breakdown: {
        gross_amount: { value: "6.00", currency_code: "USD" },
      },
    };
  }

  const answers = {
    "I-OLD": [
      transaction("T1", "2026-01-05T00:00:00Z"),
      transaction("T2", "2026-02-05T00:00:00Z"),
    ],
    "I-NEW": [
      transaction("T3", "2026-03-05T00:00:00Z"),
      transaction("T2", "2026-02-05T00:00:00Z"),
    ],
  };

  beforeEach(function () {
    paymentHistory._cache.clear();
    spyOn(global, "fetch").and.callFake(async (url) => {
      const id = /subscriptions\/([^/]+)\/transactions/.exec(url)[1];
      return {
        ok: Boolean(answers[id]),
        status: answers[id] ? 200 : 404,
        json: async () => ({ transactions: answers[id] }),
      };
    });
  });

  it("lists payments from subscriptions a restart replaced", async function () {
    const user = {
      uid: "uid",
      created: Date.parse("2025-12-01"),
      paypal: { id: "I-NEW", create_time: "2026-03-01T00:00:00Z" },
      paypalPrevious: ["I-OLD"],
    };

    const { payments, failed } = await paymentHistory(user);

    expect(failed).toBe(false);
    expect(payments.map((payment) => payment.id)).toEqual(["T3", "T2", "T1"]);
  });

  it("lists payments for a user with only replaced subscriptions", async function () {
    expect(
      paymentHistory.hasPaymentHistory({ paypalPrevious: ["I-OLD"] })
    ).toBe(true);

    const { payments } = await paymentHistory({
      uid: "uid",
      paypal: {},
      paypalPrevious: ["I-OLD"],
    });

    expect(payments.length).toBe(2);
  });

  it("reports a failure when a replaced subscription can't be read", async function () {
    const { payments, failed } = await paymentHistory({
      uid: "uid",
      paypal: { id: "I-NEW" },
      paypalPrevious: ["I-GONE"],
    });

    expect(failed).toBe(true);
    expect(payments).toEqual([]);
  });
});
