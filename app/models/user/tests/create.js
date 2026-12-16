describe("user", function () {
  const User = require("models/user");
  const create = User.create;
  const remove = User.remove;

  it("creates and deletes a user", async function () {
    const email = "XXX@gmail.com";
    const passwordHash = "123";
    const subscription = {};
    const paypal = {};

    const user = await create(email, passwordHash, subscription, paypal);
    expect(user).toEqual(jasmine.any(Object));
    expect(user.created).toEqual(jasmine.any(Number));
    expect(user.created).toBeGreaterThan(0);
    expect(user.welcomeEmailSent).toBe(false);
    expect(user.paymentMethods).toEqual([]);

    await remove(user.uid);
  });

  it("retries with a new ID, writing nothing, when the ID is taken", async function () {
    const client = require("models/client");

    const claimed = [];
    const writes = [];

    spyOn(client, "setNX").and.callFake(async function (userKey) {
      claimed.push(userKey);
      return claimed.length > 1;
    });

    spyOn(client, "multi").and.callFake(function () {
      return {
        sAdd: function (...args) {
          writes.push(["sAdd", ...args]);
          return this;
        },
        set: function (...args) {
          writes.push(["set", ...args]);
          return this;
        },
        exec: async function () {
          return [];
        },
      };
    });

    const user = await create("retry-false@gmail.com", "hash", {}, {});

    expect(claimed.length).toBe(2);
    expect(claimed[1]).toBe("user:" + user.uid + ":info");
    expect(client.multi).toHaveBeenCalledTimes(1);
    const takenUid = claimed[0].split(":")[1];
    const mentions = (uid) =>
      writes.some((args) => args.some((arg) => String(arg).includes(uid)));
    expect(mentions(user.uid)).toBe(true);
    expect(mentions(takenUid)).toBe(false);
  });
});
