const client = require("../../client");
const email = require("../../../helper/email");
const key = require("../key");
const emailRecovered = require("../emailRecovered");

describe("user emailRecovered", function () {
  const uid = "user_recovered_email_test";
  const subscriptionId = "sub_recovered_email_test";

  beforeEach(async function () {
    await client.del(key.recoveredEmail(uid, subscriptionId));
    spyOn(email, "RECOVERED");
  });

  afterEach(async function () {
    await client.del(key.recoveredEmail(uid, subscriptionId));
  });

  it("sends the email once when the page and the webhook race", async function () {
    const sent = await Promise.all([
      emailRecovered(uid, subscriptionId),
      emailRecovered(uid, subscriptionId),
    ]);

    expect(sent.filter(Boolean).length).toBe(1);
    expect(email.RECOVERED).toHaveBeenCalledTimes(1);
    expect(email.RECOVERED).toHaveBeenCalledWith(uid);
  });

  it("expires the claim within an hour", async function () {
    await emailRecovered(uid, subscriptionId);

    const ttl = await client.ttl(key.recoveredEmail(uid, subscriptionId));
    expect(ttl).toBeGreaterThan(3500);
    expect(ttl).toBeLessThanOrEqual(3600);
  });

  it("sends again for another subscription", async function () {
    await emailRecovered(uid, subscriptionId);
    await emailRecovered(uid, subscriptionId + "_other");
    await client.del(key.recoveredEmail(uid, subscriptionId + "_other"));

    expect(email.RECOVERED).toHaveBeenCalledTimes(2);
  });
});
