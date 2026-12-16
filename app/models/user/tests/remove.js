const client = require("models/client");
const key = require("../key");
const User = require("../index");
const remove = User.remove;
const create = User.create;
const getById = User.getById;
const hashPassword = User.hashPassword;

describe("user remove", function () {
  const email = "remove@example.com";
  const customerId = "cus_remove_test";
  const paypalId = "I-REMOVE_TEST";
  let createdUids = [];

  async function createTestUser(options) {
    options = options || {};
    const userEmail = options.email || email;
    const passwordHash = await hashPassword("password");
    const subscription = options.subscription || {};
    const paypal = options.paypal || {};
    const user = await create(userEmail, passwordHash, subscription, paypal);
    createdUids.push(user.uid);
    return user;
  }

  afterEach(async function () {
    // Clean up by the user's real (randomly generated) uid, not a fixed
    // placeholder, so a leftover record isn't left behind if a test fails
    // before its own remove() call runs.
    for (let i = 0; i < createdUids.length; i++) {
      const createdUid = createdUids[i];
      await client.del([
        key.user(createdUid),
        "sync:lease:" + createdUid,
        "sync:again:" + createdUid,
      ]);
      await client.sRem(key.uids, createdUid);
    }
    createdUids = [];

    await client.del([
      key.email(email),
      key.customer(customerId),
      key.paypal(paypalId),
    ]);
  });

  it("removes user from Redis", async function () {
    const user = await createTestUser();
    await remove(user.uid);
    const result = await getById(user.uid);
    expect(result).toBeNull();
  });

  it("removes the keys under the user's prefix", async function () {
    const user = await createTestUser();
    await client.set("user:" + user.uid + ":git:token", "token");
    await client.set("user:" + user.uid + ":git:status", "status");

    await remove(user.uid);

    expect(await client.exists("user:" + user.uid + ":git:token")).toBe(0);
    expect(await client.exists("user:" + user.uid + ":git:status")).toBe(0);
  });

  it("removes user from uids set", async function () {
    const user = await createTestUser();
    const beforeMembers = await client.sMembers(key.uids);
    expect(beforeMembers).toContain(user.uid);

    await remove(user.uid);

    const afterMembers = await client.sMembers(key.uids);
    expect(afterMembers).not.toContain(user.uid);
  });

  it("removes email index", async function () {
    const user = await createTestUser();
    const beforeEmail = await client.get(key.email(user.email));
    expect(beforeEmail).toEqual(user.uid);

    await remove(user.uid);

    const afterEmail = await client.get(key.email(user.email));
    expect(afterEmail).toBeNull();
  });

  it("removes Stripe customer index", async function () {
    const user = await createTestUser({
      subscription: { customer: customerId },
    });
    const beforeCustomer = await client.get(key.customer(customerId));
    expect(beforeCustomer).toEqual(user.uid);

    await remove(user.uid);

    const afterCustomer = await client.get(key.customer(customerId));
    expect(afterCustomer).toBeNull();
  });

  it("removes PayPal subscription index", async function () {
    const user = await createTestUser({ paypal: { id: paypalId } });
    const beforePaypal = await client.get(key.paypal(paypalId));
    expect(beforePaypal).toEqual(user.uid);

    await remove(user.uid);

    const afterPaypal = await client.get(key.paypal(paypalId));
    expect(afterPaypal).toBeNull();
  });

  it("removes sync lease keys", async function () {
    const user = await createTestUser();
    await client.set("sync:lease:" + user.uid, "value");
    await client.set("sync:again:" + user.uid, "value");

    await remove(user.uid);

    const leaseAfter = await client.get("sync:lease:" + user.uid);
    const againAfter = await client.get("sync:again:" + user.uid);
    expect(leaseAfter).toBeNull();
    expect(againAfter).toBeNull();
  });

  it("returns error for non-existent user", async function () {
    const error = await remove("user_nonexistent").then(
      function () {
        return null;
      },
      function (err) {
        return err;
      }
    );
    expect(error).not.toBeNull();
    expect(error.message).toEqual("No user");
  });

  it("handles user with both Stripe and PayPal subscriptions", async function () {
    const user = await createTestUser({
      subscription: { customer: customerId },
      paypal: { id: paypalId },
    });

    await remove(user.uid);

    expect(await client.get(key.customer(customerId))).toBeNull();
    expect(await client.get(key.paypal(paypalId))).toBeNull();
    expect(await getById(user.uid)).toBeNull();
  });

  it("handles user with no subscriptions", async function () {
    const user = await createTestUser({ subscription: {}, paypal: {} });

    await remove(user.uid);

    expect(await getById(user.uid)).toBeNull();
  });
});
