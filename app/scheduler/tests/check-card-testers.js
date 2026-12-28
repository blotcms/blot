describe("scheduler check-card-testers", function () {
  const config = require("../../config");
  const stripe = require("../../helper/stripe");
  const check = require("../check-card-testers");

  // Jasmine 3.3 has no toBeRejectedWithError
  async function rejection(promise) {
    try {
      await promise;
    } catch (err) {
      return err.message;
    }
    throw new Error("expected a rejection");
  }

  it("rejects when Stripe isn't configured", async function () {
    const secret = config.stripe.secret;
    config.stripe.secret = "";
    stripe._reset();

    try {
      expect(await rejection(check())).toEqual("BLOT_STRIPE_SECRET is not set");
    } finally {
      config.stripe.secret = secret;
      stripe._reset();
    }
  });
});
