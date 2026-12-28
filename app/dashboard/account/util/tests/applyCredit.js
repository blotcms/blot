describe("applyCredit", function () {
  const applyCredit = require("../applyCredit");
  const usd = (balance) => ({ balance, currency: "usd" });

  it("keeps what a larger credit leaves", function () {
    expect(applyCredit(usd(-3500), 62, "usd")).toEqual({
      amount: "$35",
      covers: true,
      toPay: "$0",
      left: "$34.38",
    });
  });

  it("covers a bill of exactly the credit", function () {
    expect(applyCredit(usd(-62), 62, "usd")).toEqual({
      amount: "$0.62",
      covers: true,
      toPay: "$0",
      left: false,
    });
  });

  it("leaves the rest of the bill to pay after a smaller credit", function () {
    expect(applyCredit(usd(-10), 62, "usd")).toEqual({
      amount: "$0.10",
      covers: false,
      toPay: "$0.52",
      left: false,
    });
  });

  it("ignores a missing credit, a debt and another currency", function () {
    expect(applyCredit(undefined, 62, "usd")).toBeUndefined();
    expect(applyCredit(usd(0), 62, "usd")).toBeUndefined();
    expect(applyCredit(usd(500), 62, "usd")).toBeUndefined();
    expect(applyCredit(usd(-3500), 62, "eur")).toBeUndefined();
  });
});
