const client = require("../../../models/client");
const User = require("../../../models/user");
const checkPassword = require("../checkPassword");
const passwordLimit = require("../passwordLimit");

// Runs checkPassword and resolves with the error it passed on
function run(req) {
  return new Promise(function (resolve) {
    checkPassword(req, {}, (err) => resolve(err || null));
  });
}

describe("log-in password limit", function () {
  beforeEach(function () {
    this.uid = "user_passwordlimit_" + Date.now() + Math.random();
    this.req = {
      ip: "127.0.0.1",
      body: { password: "wrong" },
      query: {},
      user: { uid: this.uid, email: "limit@example.com" },
    };
    spyOn(User, "checkPassword").and.returnValue(Promise.resolve(false));
    spyOn(console, "log");
  });

  afterEach(async function () {
    await client.del(
      passwordLimit.WINDOWS.map((window) => passwordLimit.key(window, this.uid))
    );
  });

  it("allows ten wrong passwords, then refuses without checking the eleventh", async function () {
    for (let i = 0; i < 10; i++) {
      expect((await run(this.req)).code).toEqual("BADPASSWORD");
    }

    User.checkPassword.calls.reset();

    expect((await run(this.req)).code).toEqual("TOOMANYPASSWORDS");
    expect(User.checkPassword).not.toHaveBeenCalled();
  });

  it("counts wrong passwords per account in Redis, expiring with each window", async function () {
    await run(this.req);
    this.req.ip = "10.0.0.1";
    await run(this.req);

    for (const window of passwordLimit.WINDOWS) {
      const key = passwordLimit.key(window, this.uid);
      expect(await client.get(key)).toEqual("2");

      const ttl = await client.pTTL(key);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(window.ms);
    }
  });

  it("does not count a right password", async function () {
    User.checkPassword.and.returnValue(Promise.resolve(true));
    spyOn(User.totp, "isEnabled").and.callFake(() =>
      Promise.reject(new Error("stop here"))
    );

    await run(this.req);

    expect(await passwordLimit.isLimited(this.uid)).toBe(false);
    const key = passwordLimit.key(passwordLimit.WINDOWS[0], this.uid);
    expect(await client.get(key)).toBeNull();
  });

  it("logs the account and address of each wrong password", async function () {
    await run(this.req);

    expect(console.log).toHaveBeenCalledWith(
      "[log-in] wrong password uid=" +
        this.uid +
        " email=limit@example.com ip=127.0.0.1"
    );
  });
});
