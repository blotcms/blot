const crypto = require("crypto");
const User = require("../../../models/user");
const Email = require("../../../helper/email");
const client = require("../../../models/client");
const key = require("../../../models/user/key");
const requestReset = require("../requestReset");
const checkReset = require("../checkReset");
const { limits } = require("../rateLimitReset");

// Runs a reset middleware and resolves with what it did: the view it
// rendered or the error it passed on
function run(middleware, req) {
  req.query = req.query || {};

  return new Promise(function (resolve) {
    const res = {
      locals: {},
      headersSent: false,
      setHeader: function () {},
      render: (view) => resolve({ view: view, res: res }),
    };

    middleware(req, res, (err) => resolve({ error: err, res: res }));
  });
}

function random(n) {
  return Math.floor(Math.random() * n);
}

function emailKey(email) {
  return (
    "rate-limit:log-in-reset:email:" +
    crypto.createHash("sha256").update(email).digest("hex")
  );
}

describe("password reset rate limit", function () {
  const alice = { uid: "reset_limit_alice", isDisabled: false, blogs: [] };

  beforeEach(function () {
    this.email = "alice" + Date.now() + random(1e9) + "@example.com";
    this.ip = "10.2." + random(256) + "." + random(256);
    this.keys = [emailKey(this.email), "rate-limit:log-in-reset:ip:" + this.ip];

    spyOn(Email, "SET_PASSWORD").and.callFake(async () => undefined);
    spyOn(User, "getByEmail").and.callFake(async (address) =>
      address.trim().toLowerCase() === this.email
        ? Object.assign({ email: this.email, passwordHash: "hash" }, alice)
        : null
    );

    // Asks for a reset of this email from an address of its own, unless
    // given one
    this.ask = (email, ip) =>
      run(requestReset, {
        ip: ip || "10.3." + random(256) + "." + random(256),
        body: { email: email || this.email, reset: "" },
      });
  });

  afterEach(async function () {
    for (const call of Email.SET_PASSWORD.calls.all()) {
      const token = new URL(call.args[1].url).searchParams.get("token");
      await client.del(key.accessToken(token));
    }
    await client.del(this.keys);
  });

  it("emails five links an hour for one email, then answers the same but sends nothing", async function () {
    const answers = [];
    for (let i = 0; i < limits.email + 1; i++) answers.push(await this.ask());

    expect(Email.SET_PASSWORD).toHaveBeenCalledTimes(limits.email);

    const first = answers[0];
    const last = answers[answers.length - 1];
    expect(last.error).toBeUndefined();
    expect(last.view).toBe(first.view);
    expect(Object.keys(last.res.locals).sort()).toEqual(
      Object.keys(first.res.locals).sort()
    );
    expect(last.res.locals.sent).toBe(first.res.locals.sent);
    expect(last.res.locals.requested).toBe(first.res.locals.requested);
  });

  it("counts an email however it is capitalised", async function () {
    for (let i = 0; i < limits.email; i++)
      await this.ask(i % 2 ? this.email.toUpperCase() : " " + this.email);

    await this.ask();

    expect(Email.SET_PASSWORD).toHaveBeenCalledTimes(limits.email);
  });

  it("counts requests for an unknown email the same way", async function () {
    const nobody = "nobody" + Date.now() + random(1e9) + "@example.com";
    this.keys.push(emailKey(nobody));

    for (let i = 0; i < limits.email + 1; i++) await this.ask(nobody);

    expect(await client.get(emailKey(nobody))).toBe(String(limits.email + 1));
  });

  it("counts per email in Redis, without the email in the key, expiring within the hour", async function () {
    await this.ask();
    await this.ask();

    expect(await client.get(emailKey(this.email))).toBe("2");

    const ttl = await client.pTTL(emailKey(this.email));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(limits.windowMs);

    const stored = await client.keys("rate-limit:log-in-reset:email:*");
    expect(stored.some((name) => name.includes(this.email))).toBe(false);
  });

  it("allows thirty requests an hour from one address, then sends nothing", async function () {
    const others = [];

    for (let i = 0; i < limits.ip; i++) {
      const other =
        "other" + i + "-" + Date.now() + random(1e9) + "@example.com";
      others.push(other);
      await this.ask(other, this.ip);
    }
    this.keys.push(...others.map(emailKey));

    expect(await client.get("rate-limit:log-in-reset:ip:" + this.ip)).toBe(
      String(limits.ip)
    );

    const result = await this.ask(this.email, this.ip);

    expect(result.error).toBeUndefined();
    expect(result.view).toBe("dashboard/log-in/reset");
    expect(Email.SET_PASSWORD).not.toHaveBeenCalled();

    // The same email from another address still gets its link
    await this.ask();
    expect(Email.SET_PASSWORD).toHaveBeenCalledTimes(1);
  });

  it("does not count requests over the address limit against the email", async function () {
    for (let i = 0; i < limits.ip; i++) {
      const other =
        "other" + i + "-" + Date.now() + random(1e9) + "@example.com";
      this.keys.push(emailKey(other));
      await this.ask(other, this.ip);
    }

    // The flooding address goes on asking for this email
    for (let i = 0; i < limits.email + 1; i++)
      await this.ask(this.email, this.ip);

    expect(await client.get(emailKey(this.email))).toBeNull();
    expect(Email.SET_PASSWORD).not.toHaveBeenCalled();

    // So the person still gets their link from their own address
    await this.ask();
    expect(Email.SET_PASSWORD).toHaveBeenCalledTimes(1);
  });

  it("limits the links the log-in form sends to an account without a password", async function () {
    const logIn = () =>
      run(checkReset, {
        ip: "10.3." + random(256) + "." + random(256),
        body: { email: this.email },
        user: Object.assign({}, alice, { passwordHash: "" }),
      });

    for (let i = 0; i < limits.email + 1; i++) {
      const result = await logIn();
      expect(result.view).toBe("dashboard/log-in/reset");
    }

    expect(Email.SET_PASSWORD).toHaveBeenCalledTimes(limits.email);
  });
});
