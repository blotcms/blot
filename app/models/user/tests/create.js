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

  it("retries creation when SETNX reports collision with false", async function () {
    const client = require("models/client");

    let execCalls = 0;

    spyOn(client, "multi").and.callFake(function () {
      const commands = [];

      return {
        sAdd: function () {
          commands.push("sAdd");
          return this;
        },
        setNX: function () {
          commands.push("setNX");
          return this;
        },
        set: function () {
          commands.push("set");
          return this;
        },
        exec: async function () {
          execCalls += 1;

          if (execCalls === 1) return [1, false, "OK", "OK"];
          return [1, true, "OK", "OK"];
        },
      };
    });

    const user = await create("retry-false@gmail.com", "hash", {}, {});
    expect(user).toEqual(jasmine.any(Object));
    expect(execCalls).toBe(2);
  });
});
