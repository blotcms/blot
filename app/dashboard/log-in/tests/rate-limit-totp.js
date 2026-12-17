const client = require("../../../models/client");
const rateLimitTotp = require("../rateLimitTotp");

// Runs a rate limiter and resolves with the error it passed on, or null if
// it let the request through
function run(limiter, req) {
  return new Promise(function (resolve) {
    const headers = {};
    const res = {
      headersSent: false,
      setHeader: (name, value) => (headers[name] = value),
      getHeader: (name) => headers[name],
      append: (name, value) => (headers[name] = value),
      on: function () {},
      status: function () {
        return this;
      },
    };

    limiter(req, res, (err) => resolve(err || null));
  });
}

describe("two-factor code rate limit", function () {
  const [short] = rateLimitTotp;

  beforeEach(function () {
    this.uid = "user_ratelimit_" + Date.now() + Math.random();
    this.key = "rate-limit:log-in-totp:short:" + this.uid;
    this.req = {
      ip: "127.0.0.1",
      method: "POST",
      session: { pendingTotp: { uid: this.uid, createdAt: Date.now() } },
    };
  });

  afterEach(async function () {
    await client.del(this.key);
  });

  it("allows ten tries for an account, then refuses the eleventh", async function () {
    for (let i = 0; i < 10; i++) {
      expect(await run(short, this.req)).toBeNull();
    }

    const err = await run(short, this.req);

    expect(err && err.code).toEqual("TOOMANYTOTP");
  });

  it("counts tries per account in Redis, expiring with the window", async function () {
    await run(short, this.req);
    await run(short, this.req);

    expect(await client.get(this.key)).toEqual("2");

    const ttl = await client.pTTL(this.key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(5 * 60 * 1000);
  });

  it("counts tries from another address against the same account", async function () {
    for (let i = 0; i < 10; i++) {
      this.req.ip = "10.0.0." + i;
      await run(short, this.req);
    }

    this.req.ip = "10.0.0.99";
    const err = await run(short, this.req);

    expect(err && err.code).toEqual("TOOMANYTOTP");
  });
});
