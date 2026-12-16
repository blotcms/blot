describe("user", function () {
  var User = require("models/user");
  var create = User.create;
  var remove = User.remove;

  it("creates and deletes a user", async function () {
    var email = "XXX@gmail.com";
    var passwordHash = "123";
    var subscription = {};
    var paypal = {};

    var user = await create(email, passwordHash, subscription, paypal);
    expect(user).toEqual(jasmine.any(Object));
    expect(user.created).toEqual(jasmine.any(Number));
    expect(user.created).toBeGreaterThan(0);
    expect(user.welcomeEmailSent).toBe(false);
    expect(user.paymentMethods).toEqual([]);

    await remove(user.uid);
  });

  it("retries with a new ID, writing nothing, when the ID is taken", async function () {
    var client = require("models/client");

    var claimed = [];
    var writes = [];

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

    var user = await create("retry-false@gmail.com", "hash", {}, {});

    expect(claimed.length).toBe(2);
    expect(claimed[1]).toBe("user:" + user.uid + ":info");
    expect(client.multi).toHaveBeenCalledTimes(1);
    var takenUid = claimed[0].split(":")[1];
    var mentions = (uid) =>
      writes.some((args) => args.some((arg) => String(arg).includes(uid)));
    expect(mentions(user.uid)).toBe(true);
    expect(mentions(takenUid)).toBe(false);
  });
});
