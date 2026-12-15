describe("Stripe events handled once", function () {
  const client = require("models/client");
  const stripeEvents = require("dashboard/webhooks/stripeEvents");

  beforeEach(function () {
    this.id = "evt_test_" + Date.now() + "_" + Math.random().toString(36);
  });

  afterEach(async function () {
    await client.del(stripeEvents.key(this.id));
  });

  it("lets one delivery claim an event", async function () {
    expect(await stripeEvents.claim(this.id)).toBe(true);
    expect(await stripeEvents.claim(this.id)).toBe(false);
  });

  it("remembers a handled event for longer than Stripe retries", async function () {
    await stripeEvents.claim(this.id);
    await stripeEvents.done(this.id);

    expect(await stripeEvents.claim(this.id)).toBe(false);
    expect(await client.ttl(stripeEvents.key(this.id))).toBeGreaterThan(
      3 * 24 * 60 * 60
    );
  });

  it("lets a claim lapse, in case its handler died", async function () {
    await stripeEvents.claim(this.id);

    const ttl = await client.ttl(stripeEvents.key(this.id));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(5 * 60);
  });

  it("lets a failed event be claimed again", async function () {
    await stripeEvents.claim(this.id);
    await stripeEvents.release(this.id);

    expect(await stripeEvents.claim(this.id)).toBe(true);
  });

  it("always handles an event without an id", async function () {
    expect(await stripeEvents.claim(undefined)).toBe(true);
    expect(await stripeEvents.claim(undefined)).toBe(true);
  });
});
