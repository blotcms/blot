const client = require("models/client");
const key = require("../key");
const getByPayPalSubscriptionId = require("../getByPayPalSubscriptionId");

describe("user getByPayPalSubscriptionId", function () {
  const uid = "user_paypal_test";
  const subscriptionId = "I-TEST123";
  const validUser = {
    uid: uid,
    email: "paypal@example.com",
    blogs: [],
    isDisabled: false,
    lastSession: "",
    passwordHash: "hash123",
    subscription: {},
    paypal: { id: subscriptionId },
  };

  beforeEach(async function () {
    await client.set(key.user(uid), JSON.stringify(validUser));
    await client.set(key.paypal(subscriptionId), uid);
    await client.sAdd(key.uids, uid);
  });

  afterEach(async function () {
    await client.del([key.user(uid), key.paypal(subscriptionId)]);
    await client.sRem(key.uids, uid);
  });

  it("returns null for non-existent PayPal subscription ID", async function () {
    const result = await getByPayPalSubscriptionId("I-NONEXISTENT");
    expect(result).toBeNull();
  });

  it("retrieves a user by PayPal subscription ID", async function () {
    const result = await getByPayPalSubscriptionId(subscriptionId);
    expect(result.uid).toEqual(uid);
    expect(result.paypal.id).toEqual(subscriptionId);
  });

  it("returns null when PayPal index exists but user does not", async function () {
    await client.del(key.user(uid));
    const result = await getByPayPalSubscriptionId(subscriptionId);
    expect(result).toBeNull();
  });
});
